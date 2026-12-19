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
}
