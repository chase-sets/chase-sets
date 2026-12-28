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

  test("seller gives one eBay listing a custom label and sees it arrive @marketplace-seller @browser-e2e-seed @mobile", async ({
    page,
  }) => {
    test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
    const writes: unknown[] = [];
    let polls = 0;
    const view = {
      enabled: true,
      needs: null,
      stage: null,
      reason: null,
      list: null,
      chosen: 0,
      labels: [],
      counts: [],
    };
    const choice = (key: string, listingId: string, title: string) => ({
      key,
      listingId,
      title,
      quantity: 1,
      priceUsd: "45.00",
      itemTitle: title,
      itemSubtitle: "Base Set",
      label: "CS" + listingId,
    });
    const list = {
      proof: "shown",
      total: 2,
      choices: [choice("a", "110001", "Ponyta 60/102 PSA 9"), choice("b", "110002", "Muk 13/62 CGC 9")],
      skipped: [{ reason: "labelled", count: 1, titles: ["Mew 8/64"] }],
    };
    const result = (status: string) => ({
      labels: [{ listingId: "110002", title: "Muk 13/62 CGC 9", label: "CS110002", status, message: null }],
      counts: [{ status, count: 1 }],
    });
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
      if (req.url !== "/api/channels/ebay/connections/conn_active/listing-labels") {
        res.writeHead(404).end();
        return;
      }
      if (req.method === "POST") {
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        req.on("end", () => {
          writes.push(JSON.parse(body));
          json({ ...view, stage: "confirmed", chosen: 1 });
        });
        return;
      }
      if (!writes.length) return json({ ...view, stage: "ready", list });
      if (++polls === 1) return json({ ...view, stage: "sent", chosen: 1, ...result("sending") });
      return json({ ...view, stage: "done", chosen: 1, ...result("set") });
    });
    await withLocalMarketplace(page, api, async (origin) => {
      await page.goto(origin + "/account/channels/ebay/conn_active/labels");
      const muk = page.getByRole("checkbox", { name: /Muk/ });
      await expect(muk).not.toBeChecked();
      await expect(page.getByText(/Only the custom label changes on eBay/)).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
      await muk.check();
      await page.getByRole("button", { name: "Add labels to ticked listings" }).click();
      await expect(page.getByRole("heading", { name: "Checking the listings you ticked" })).toBeVisible();
      await expect(page.getByRole("heading", { name: "Adding 1 label on eBay" })).toBeVisible();
      await expect(muk).toHaveCount(0);
      await expect(page.getByText("On eBay: 1")).toBeVisible({ timeout: 15000 });
      await expect(page.getByRole("link", { name: "Go to eBay listings" })).toBeVisible();
      expect(writes).toEqual([{ intent: "confirm", proof: "shown", listings: ["b"] }]);
      expect(polls).toBe(2);
    });
  });
}
