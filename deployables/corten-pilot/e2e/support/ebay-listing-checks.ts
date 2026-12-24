import { createServer } from "node:http";
import { expect, test } from "@playwright/test";
import { withLocalMarketplace } from "./local-marketplace";
import { onCortenMarketplace, onDeployedMarketplace } from "./system";

export function registerEbayListingCheckTests() {
  test("seller checks existing eBay listings once and sees progress without resubmitting @marketplace-seller @browser-e2e-seed @mobile", async ({
    page,
  }) => {
    test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
    const writes: unknown[] = [];
    let polls = 0;
    const api = createServer((req, res) => {
      const json = (body: unknown) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.url === "/api/auth/session")
        return json({
          actor: {
            userId: "usr_demo",
            accountId: "acc_demo",
            roleKey: "seller",
            permissions: ["channels.view", "channels.manage"],
          },
        });
      if (req.url !== "/api/channels/ebay/connections/conn_active/listing-matches") {
        res.writeHead(404).end();
        return;
      }
      if (req.method === "POST") {
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        req.on("end", () => {
          writes.push(JSON.parse(body));
          json({ state: "checking", checked: 0 });
        });
        return;
      }
      if (!writes.length) return json({ summary: true });
      if (++polls === 1) return json({ state: "checking", checked: 100, total: 152 });
      return json({
        found: 1,
        canReview: true,
        held: true,
        needsReview: 1,
        proof: "snapshot",
        rows: [
          {
            title: "Pikachu",
            status: "review",
            leaveKey: "skip",
            choices: [{ key: "binder", title: "Pikachu", subtitle: "Binder", quantity: 1 }],
          },
        ],
      });
    });
    await withLocalMarketplace(page, api, async (origin) => {
      await page.goto(origin + "/account/channels/ebay/conn_active/listings");
      const scan = page.getByRole("button", { name: "Check for existing eBay listings" });
      await scan.click();
      await expect(page.getByText(/Getting your inventory from eBay/)).toBeVisible();
      await expect(scan).toHaveCount(0);
      await expect(page.getByText("Checked 100 of 152 inventory items")).toBeVisible({ timeout: 10000 });
      await expect(page.getByRole("combobox", { name: /Pikachu/ })).toHaveValue("", { timeout: 10000 });
      await expect(page.getByRole("button", { name: "Refresh progress" })).toHaveCount(0);
      await expect(scan).toBeVisible();
      expect(writes).toEqual([{ intent: "scan" }]);
      expect(polls).toBe(2);
    });
  });

  test("seller lists every ready card on eBay with one press and watches it finish @marketplace-seller @browser-e2e-seed @mobile", async ({
    page,
  }) => {
    test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
    const writes: unknown[] = [];
    let polls = 0;
    const none = { count: 0, items: [] };
    const view = { needs: null, ready: none, waiting: none, refused: none, problems: [], withoutPhoto: 0 };
    const card = (listingId: string, title: string, priceMinor: number | null) => ({
      listingId,
      inventoryItemId: "inv_" + listingId,
      title,
      subtitle: "Fossil",
      priceMinor,
      quantity: priceMinor && 1,
    });
    const cards = [card("lst_1", "Dragonite 4/62", 6800), card("lst_2", "Gengar 5/62", 12500)];
    const listed = (count: number) => ({ count, items: cards.slice(0, count) });
    const api = createServer((req, res) => {
      const json = (body: unknown) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.url === "/api/auth/session")
        return json({
          actor: {
            userId: "usr_demo",
            accountId: "acc_demo",
            roleKey: "seller",
            permissions: ["channels.view", "channels.manage"],
          },
        });
      if (req.url !== "/api/channels/ebay/connections/conn_active/new-listings") {
        res.writeHead(404).end();
        return;
      }
      if (req.method === "POST") {
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        req.on("end", () => {
          writes.push(JSON.parse(body));
          json({ ...view, waiting: listed(2) });
        });
        return;
      }
      if (!writes.length)
        return json({
          ...view,
          ready: listed(2),
          problems: [{ problem: "location", count: 1, items: [card("lst_3", "Lapras 10/62", null)] }],
          withoutPhoto: 4,
        });
      if (++polls === 1) return json({ ...view, waiting: listed(1) });
      return json({
        ...view,
        refused: { count: 1, items: [{ ...cards[1], reason: "refused", message: "Add the Set item specific." }] },
      });
    });
    await withLocalMarketplace(page, api, async (origin) => {
      await page.goto(origin + "/account/channels/ebay/conn_active/new-listings");
      const listAll = page.getByRole("button", { name: "List all 2 cards on eBay" });
      await expect(listAll).toBeInViewport();
      const single = page.getByRole("button", { name: "List Gengar 5/62 on eBay" });
      await expect(single).toBeHidden();
      await page.getByText("Or list them one at a time").click();
      await expect(single).toBeVisible();
      await page.getByText("1 more card can’t be listed yet").click();
      await expect(page.getByRole("link", { name: "Go to eBay setup" })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
      await listAll.click();
      await expect(page.getByRole("heading", { name: "Listing 2 cards on eBay" })).toBeVisible();
      await expect(listAll).toHaveCount(0);
      await expect(page.getByRole("heading", { name: "Listing 1 card on eBay" })).toBeVisible({ timeout: 10000 });
      await expect(page.getByText("eBay said: Add the Set item specific.")).toBeVisible({ timeout: 10000 });
      await expect(page.getByRole("button", { name: "Refresh" })).toHaveCount(0);
      expect(writes).toEqual([{ listings: "ready" }]);
      expect(polls).toBe(2);
    });
  });
}
