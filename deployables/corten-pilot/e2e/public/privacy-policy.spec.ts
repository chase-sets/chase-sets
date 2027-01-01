import { expect, test } from "@playwright/test";

// Real-browser proof of /privacy while its text is approved by the owner and not in effect.
//
// `/privacy` is a Public Presence route contributed to the public-web deployable
// only, so this spec lives beside that deployable and runs on the public-web
// Playwright project against PUBLIC_WEB_URL. The marketplace host does not serve
// the route at all: pointing this spec at it renders the marketplace not-found
// shell and fails for the wrong reason.
//
// Every wait keys on a selector, a URL, or a DOM state. `networkidle` is never
// used: public-web shares the platform runtime shell with hosts that keep
// SSE-backed connections open, so a network-idle wait would either hang or pass
// for the wrong reason. Nothing here builds a synthetic DOM — the assertions
// read the page the real route adapter renders.

const privacySectionIds = [
  "data-categories-and-sources",
  "purposes-of-use",
  "connected-marketplaces",
  "recipients-and-disclosures",
  "gpc-and-sale-share",
  "cookies-and-analytics",
  "retention",
  "privacy-rights-and-requests",
  "automated-decisionmaking-technology",
  "children",
  "security",
  "state-supplements",
  "changes-to-this-policy",
  "contact",
] as const;

// Manifest content is packet-only. If any of these strings renders, the review
// packet has leaked into the public notice.
const packetOnlyMarkers = [
  "counsel",
  "todd-ruling",
  "bounded-contexts/",
  "privacy-product-truth-inventory.mjs",
] as const;

test.describe("public-presence/public-web privacy policy route", () => {
  // Negative control for the host this suite reads. Playwright resolves the
  // project and its baseURL before any assertion here, so a spec that drifts
  // back under another deployable's testMatch — or a public-web project wired to
  // some other host — fails on the routing fact instead of silently asserting
  // against a not-found shell.
  test.beforeEach(({ baseURL }, testInfo) => {
    expect(testInfo.project.name, "the privacy policy is public-web coverage").toBe("public-web-chromium");
    const configuredPublicWebUrl = process.env.PUBLIC_WEB_URL;
    if (configuredPublicWebUrl) {
      expect(baseURL, "the public-web project must target PUBLIC_WEB_URL").toBe(configuredPublicWebUrl);
    }
  });

  test("says the same about its status in the body and the metadata @public-web-public-presence", async ({ page }) => {
    await page.goto("/privacy", { waitUntil: "domcontentloaded" });
    await expect(page).toHaveURL(/\/privacy$/);

    const policyPage = page.locator('[data-policy-key="privacy-policy"]');
    await expect(policyPage).toBeVisible();

    // Machine metadata and visible body must agree that it is not in effect.
    await expect(policyPage).toHaveAttribute("data-policy-publication-status", "not-in-effect");
    await expect(policyPage).toHaveAttribute("data-policy-version", "v2");
    await expect(policyPage).toHaveAttribute("data-policy-effective-at", "");
    await expect(page.getByText("This version isn't in effect yet")).toBeVisible();
    await expect(page.getByText("Not in effect yet", { exact: true })).toBeVisible();

    await expect(page.locator('meta[name="chase-sets:policy-publication-status"]').first()).toHaveAttribute(
      "content",
      "not-in-effect",
    );
    await expect(page.locator('meta[name="chase-sets:policy-key"]').first()).toHaveAttribute(
      "content",
      "privacy-policy",
    );
    await expect(page.locator('meta[name="chase-sets:policy-effective-at"]')).toHaveCount(0);

    // Every section renders with an addressable heading.
    for (const sectionId of privacySectionIds) {
      await expect(page.locator(`#${sectionId}`), sectionId).toBeVisible();
    }
    await expect(page.getByRole("heading", { level: 1, name: "Chase Sets Privacy Policy" })).toBeVisible();

    // The notice tells the reader what is stored on their device, in words.
    const cookiesSection = page.locator('section[aria-labelledby="cookies-and-analytics"]');
    await expect(cookiesSection.getByRole("rowheader", { name: "Signing in" })).toBeVisible();
    const cookiesText = (await cookiesSection.innerText()).replace(/\s+/g, " ");
    for (const subject of [
      "Your session, the account you are using, and a guest checkout session.",
      "Your cart, sell list, saved lists, product alerts, listing drafts and reports",
      "Light or dark mode, and your time zone for up to a year",
      "Recent searches, an unfinished review, a chosen sign-up method",
      "load scripts from Stripe, which may use its own storage",
      "the campaign tags and the page you came from",
    ]) {
      expect(cookiesText, subject).toContain(subject);
    }

    // Operator-only subjects stay outside the consumer notice boundary.
    const bodyText = (await page.locator("body").innerText()).replace(/\s+/g, " ");
    expect(bodyText).not.toContain("catalog.primaryWorkbench.observationSelection.");
    expect(bodyText).not.toContain("chase-sets-admin-pwa-v1");

    // Packet-only review-manifest content never renders.
    for (const marker of packetOnlyMarkers) {
      expect(bodyText.toLowerCase(), marker).not.toContain(marker);
    }

    // It has no effective date to show.
    expect(bodyText).not.toContain("Effective date:");
  });

  test("keeps the words in its tables whole at every width @public-web-public-presence", async ({ page }) => {
    for (const width of [320, 768, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/privacy", { waitUntil: "domcontentloaded" });
      await expect(page.locator("table").first()).toBeVisible();
      const { words, broken, overflow } = await page.evaluate(() => {
        const broken: string[] = [];
        let words = 0;
        for (const cell of document.querySelectorAll("tbody th, tbody td")) {
          const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
          while (walker.nextNode()) {
            const node = walker.currentNode;
            for (const match of (node.textContent ?? "").matchAll(/[A-Za-z]+/g)) {
              const range = document.createRange();
              range.setStart(node, match.index);
              range.setEnd(node, match.index + match[0].length);
              words += 1;
              if (new Set([...range.getClientRects()].map(({ top }) => top)).size > 1) broken.push(match[0]);
            }
          }
        }
        return { words, broken, overflow: document.documentElement.scrollWidth - window.innerWidth };
      });
      expect(words).toBeGreaterThan(100);
      expect(broken, `${width} px`).toEqual([]);
      expect(overflow, `${width} px`).toBeLessThanOrEqual(0);
    }
  });

  test("links every section from the on-page table of contents @public-web-public-presence", async ({ page }) => {
    await page.goto("/privacy", { waitUntil: "domcontentloaded" });
    const tableOfContents = page.locator('nav[aria-label="Document sections"]');
    await expect(tableOfContents).toBeVisible();

    for (const sectionId of privacySectionIds) {
      await expect(tableOfContents.locator(`a[href="#${sectionId}"]`), sectionId).toHaveCount(1);
    }

    await tableOfContents.locator('a[href="#cookies-and-analytics"]').click();
    await expect(page).toHaveURL(/#cookies-and-analytics$/);
    await expect(page.locator("#cookies-and-analytics")).toBeInViewport();
  });
});
