import { createServer } from "node:http";
import { expect, test } from "@playwright/test";
import { syntheticSeller, withLocalMarketplace } from "./local-marketplace";
import { onCortenMarketplace, onDeployedMarketplace } from "./system";

export function registerMarketCoverageTests() {
  test("seller expands in-stock market checks @marketplace-seller @browser-e2e-seed", async ({ page }, info) => {
    test.skip(
      !onCortenMarketplace || onDeployedMarketplace,
      "Uses the local marketplace binary and a synthetic seller.",
    );
    const path = "/api/channels/connections/cards";
    let failed = false;
    const api = createServer((req, res) => {
      const json = (value: unknown, status = 200) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (req.url === "/api/auth/session")
        return json({
          actor: {
            ...syntheticSeller.actor,
            permissions: ["channels.view", "channels.manage", "inventory.view"],
          },
        });
      if (req.url === path)
        return json({
          connectionId: "cards",
          providerKey: "tcgplayer",
          environment: "sandbox",
          status: "active",
          allowedActions: ["pause", "disconnect"],
        });
      if (req.url === path + "/manual-sync")
        return json({
          inboundCoverage: { state: "live", reason: null },
          run: null,
          actions: [],
          leaseCountdownMs: null,
          requestedListingCount: 0,
          composedListingCount: 0,
          attentionReason: null,
          verificationCandidate: null,
        });
      if (req.url === path + "/market-coverage")
        return failed
          ? json({}, 503)
          : json({ total: 128, fresh: 104, notChecked: 17, unmatched: 7, latestMinutes: 17, windowHours: 24 });
      return json({}, 404);
    });
    await withLocalMarketplace(page, api, async (origin) => {
      await page.goto(origin + "/account/channels/cards");
      const summary = page.getByText("Market checks: 104 of 128 in-stock products in the last 24 hours");
      const age = page.getByText("Last checked 17 min ago.");
      await expect(summary).toBeVisible();
      await expect(age).toBeHidden();
      await summary.click();
      await expect(age).toBeVisible();
      await expect(page.getByText("Not checked in the last 24 hours: 17.")).toBeVisible();
      await expect(page.getByText("Not matched to TCGplayer yet: 7.")).toBeVisible();
      await expect(page.getByText(/every language or printing/)).toBeVisible();
      const screenshot = info.outputPath("market-coverage.png");
      await page.screenshot({ path: screenshot });
      await info.attach("market-coverage", { path: screenshot, contentType: "image/png" });
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(age).toBeVisible();
      expect(await page.locator("html").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      failed = true;
      await page.reload();
      await expect(page.getByText(/Market checks are unavailable/)).toBeVisible();
      await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
      await expect(summary).toHaveCount(0);
    });
  });
}
