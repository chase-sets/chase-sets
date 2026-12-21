import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { expect, test, type Page } from "@playwright/test";
import { withLocalMarketplace } from "./support/local-marketplace";
import { onCortenMarketplace, onDeployedMarketplace } from "./support/system";

// The seller's automatic TCGplayer sales switch on a connection's page (issue 8612): one switch,
// what it does, how it works folded away, and once it is on, the last order read, the sign-in to
// finish and the orders to check. Only the API is a stand-in; nothing reaches TCGplayer.

const connection = "/api/channels/connections/cards";

function salesApi() {
  const writes: unknown[] = [];
  let enabled = false;
  const json = (res: ServerResponse, body: unknown, status = 200) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const state = () => ({
    enabled,
    absorbFrom: enabled ? "2026-12-21T15:00:00.000Z" : null,
    snapshotCapturedAt: null,
    revision: writes.length,
    lastReadAt: enabled ? "2026-12-21T16:30:00.000Z" : null,
    signIn: enabled ? "sign-in" : null,
    recoveryUrl: enabled ? "https://seller-portal.example/" : null,
    openGaps: enabled ? 1 : 0,
    openAttention: enabled ? 2 : 0,
  });
  async function respond(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://stand-in");
    if (url.pathname === "/api/auth/session")
      return json(res, {
        actor: {
          userId: "usr_demo",
          accountId: "acc_demo",
          roleKey: "seller",
          permissions: ["channels.view", "channels.manage", "orders.view", "orders.manage"],
        },
      });
    if (url.pathname === connection)
      return json(res, {
        connectionId: "cards",
        providerKey: "tcgplayer",
        environment: "production",
        status: "active",
        createdAt: "2026-12-01T12:00:00.000Z",
        allowedActions: ["pause", "disconnect"],
      });
    if (url.pathname === connection + "/manual-sync")
      return json(res, {
        inboundCoverage: { state: "live", reason: null },
        run: null,
        actions: [],
        leaseCountdownMs: null,
        requestedListingCount: 0,
        composedListingCount: 0,
        attentionReason: null,
        verificationCandidate: null,
      });
    if (url.pathname === connection + "/automatic-sales") {
      if (req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const sent = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { enabled: boolean };
        writes.push(sent);
        enabled = sent.enabled;
      }
      return json(res, state());
    }
    return json(res, { error: { code: "not_found", message: "Not found." } }, 404);
  }
  return { server: createServer((req, res) => void respond(req, res)), writes };
}

async function turnOn(page: Page, shot: string, scripted: boolean) {
  const { server, writes } = salesApi();
  await withLocalMarketplace(page, server, async (origin) => {
    await page.goto(origin + "/account/channels/cards");
    const toggle = page.getByRole("switch", { name: "Record TCGplayer sales automatically" });
    await expect(page.getByRole("heading", { name: "Automatic sales" })).toBeVisible();
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await expect(page.getByText("Off. Sales are not recorded automatically.")).toBeVisible();
    await expect(page.getByText("Earlier orders stay history only.", { exact: false })).toBeVisible();
    // How it works stays folded until asked for, and nothing is read while it is off.
    const how = page.getByText("A sale can show up a while after it happens.", { exact: false });
    await expect(how).toBeHidden();
    await page.getByText("How automatic sales work").click();
    await expect(how).toBeVisible();
    await expect(page.getByText("Last read of your TCGplayer orders")).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath(shot + "-off.png"), fullPage: true });

    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(writes).toEqual([{ enabled: true }]);
    // With a script the panel changes in place; without one the page comes back at the switch.
    await expect(page).toHaveURL(
      scripted ? origin + "/account/channels/cards" : origin + "/account/channels/cards#automatic-sales",
    );
    await expect(page.getByText("On. Counting sales from", { exact: false })).toBeVisible();
    await expect(page.getByText("Last read of your TCGplayer orders")).toBeVisible();
    await expect(page.getByText("Sign in to TCGplayer in your paired browser")).toBeVisible();
    await expect(page.getByRole("link", { name: "Open TCGplayer" })).toHaveAttribute(
      "href",
      "https://seller-portal.example/",
    );
    await expect(page.getByText("Orders to check")).toBeVisible();
    await expect(page.getByRole("link", { name: "Check orders on Seller Desk" })).toHaveAttribute(
      "href",
      "/account/desk",
    );
    await expect(page.getByText(/caught up/i)).toHaveCount(0);
    const width = page.viewportSize()?.width ?? 1280;
    expect(await page.locator("html").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({ path: test.info().outputPath(shot + "-on-" + width + ".png"), fullPage: true });

    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(writes).toEqual([{ enabled: true }, { enabled: false }]);
  });
}

test("seller turns on automatic TCGplayer sales and sees what it reads @marketplace-seller @browser-e2e-seed", async ({
  page,
}) => {
  test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
  await turnOn(page, "automatic-sales-desktop", true);
});

test.describe("without a script", () => {
  test.use({ javaScriptEnabled: false });
  test("seller turns on automatic TCGplayer sales with a plain form post @marketplace-seller @browser-e2e-seed", async ({
    page,
  }) => {
    test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
    await turnOn(page, "automatic-sales-no-script", false);
  });
});
