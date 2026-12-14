import { expect, test } from "@playwright/test";
import { signInWithPassword } from "./support/auth";
import { marketplaceBrowserE2eSellerCredentials } from "./support/seed-contract";
import { onCortenMarketplace, onDeployedMarketplace } from "./support/system";

test("seller opens the ready pick queue from shipping @marketplace-seller @mobile", async ({ page }) => {
  test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses the local seller and fulfillment seed.");
  const path = "/account/sales/shipments";
  await page.goto("/sign-in?returnTo=" + encodeURIComponent(path));
  await signInWithPassword(page, new URL(page.url()).origin, marketplaceBrowserE2eSellerCredentials());
  await page.goto(path);
  await page.getByRole("link", { name: "Pick list", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Pick list", level: 1 })).toBeVisible();
  await expect(page.getByRole("heading", { name: /^Ready orders: \d+ · Units: \d+$/ })).toBeVisible();
  await page.getByRole("link", { name: "Back to shipping" }).click();
  await expect(page).toHaveURL(new RegExp(path + "$"));
});
