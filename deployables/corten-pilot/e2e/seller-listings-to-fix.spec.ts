import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { expect, test, type Page } from "@playwright/test";
import { withLocalMarketplace } from "./support/local-marketplace";
import { onCortenMarketplace, onDeployedMarketplace } from "./support/system";

// Listings to fix (issue 15538): a seller sees what stops a channel, then the stuck listings under
// what is wrong with them, and narrows them to one channel. Only the API is a stand-in; nothing
// reaches a channel.

const rows = [
  ["cards", "tcgplayer", "price", "Charizard", "Base Set", "Near Mint · Unlimited Holofoil"],
  ["auctions", "ebay", "text", "Umbreon VMAX (Alternate Art Secret)", "Evolving Skies", "Near Mint · Holofoil"],
  ["cards", "tcgplayer", "product-unknown", "Abra", "Twilight Masquerade", "Lightly Played · Reverse Holofoil"],
  ["cards", "tcgplayer", "product-unknown", "Pikachu", "Celebrations", "Near Mint · Holofoil"],
  ["cards", "tcgplayer", "other-change-waiting", "Gengar", "Fossil", "Moderately Played · 1st Edition Holofoil"],
] as const;

function toFixApi() {
  const json = (res: ServerResponse, body: unknown, status = 200) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const counts = rows.reduce<{ connectionId: string; providerKey: string; reason: string; count: number }[]>(
    (found, [connectionId, providerKey, reason]) => {
      const known = found.find((entry) => entry.connectionId === connectionId && entry.reason === reason);
      if (known) known.count += 1;
      else found.push({ connectionId, providerKey, reason, count: 1 });
      return found;
    },
    [],
  );
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://stand-in");
    if (url.pathname === "/api/auth/session")
      return json(res, {
        actor: {
          userId: "usr_demo",
          accountId: "acc_demo",
          roleKey: "seller",
          permissions: ["channels.view", "channels.manage"],
        },
      });
    if (url.pathname === "/api/channels/listings-to-fix") {
      const [connection, reason] = [url.searchParams.get("connection"), url.searchParams.get("reason")];
      return json(res, {
        connections: [{ connectionId: "cards", providerKey: "tcgplayer", problem: "sync-not-started", listings: 75 }],
        drafts: 608,
        counts,
        items: rows
          .filter((row) => (!connection || row[0] === connection) && (!reason || row[2] === reason))
          .map(([connectionId, providerKey, why, title, subtitle, detail]) => ({
            connectionId,
            providerKey,
            listingId: "lst_" + title.split(" ")[0]?.toLowerCase(),
            title,
            subtitle,
            detail,
            reason: why,
            since: "2026-12-22T17:05:00.000Z",
          })),
        nextCursor: null,
      });
    }
    return json(res, { error: { code: "not_found", message: "Not found." } }, 404);
  });
}

async function findWhatToFix(page: Page, shot: string) {
  await withLocalMarketplace(page, toFixApi(), async (origin) => {
    await page.goto(origin + "/account/channels/listings-to-fix");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Listings to fix");
    await expect(page.getByRole("heading", { name: "Syncing to TCGplayer hasn't started" })).toBeVisible();
    expect(await page.locator("html").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({ path: test.info().outputPath(shot + ".png"), fullPage: true });

    await page.getByRole("link", { name: "eBay (1)" }).click();
    await expect(page).toHaveURL(origin + "/account/channels/listings-to-fix?connection=auctions");
    await expect(page.getByRole("heading", { level: 3 })).toHaveText(["Umbreon VMAX (Alternate Art Secret)"]);
    await expect(page.getByRole("link", { name: "Check sync settings: Umbreon", exact: false })).toHaveAttribute(
      "href",
      "/account/channels/publication/auctions",
    );
    expect(await page.locator("html").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  });
}

test("seller finds what stops a listing on a channel @marketplace-seller @browser-e2e-seed", async ({ page }) => {
  test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
  await findWhatToFix(page, "listings-to-fix-desktop");
});

test.describe("on a phone without a script", () => {
  test.use({ javaScriptEnabled: false, viewport: { width: 390, height: 844 } });
  test("seller finds what stops a listing with plain links @marketplace-seller @browser-e2e-seed", async ({ page }) => {
    test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
    await findWhatToFix(page, "listings-to-fix-phone");
  });
});
