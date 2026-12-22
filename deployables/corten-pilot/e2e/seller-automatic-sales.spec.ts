import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { expect, test, type Page } from "@playwright/test";
import { withLocalMarketplace } from "./support/local-marketplace";
import { onCortenMarketplace, onDeployedMarketplace } from "./support/system";

// The seller's automatic TCGplayer sales switch on a connection's page (issue 8612): one switch,
// what it does, how it works folded away, and once it is on, the last order read and the sign-in to
// finish; and the orders to check above it, answered one by one. Only the API is a stand-in; nothing
// reaches TCGplayer.

const connection = "/api/channels/connections/cards";

const item = (title: string, description: string | null, inventoryItemId: string | null) => ({
  title,
  description,
  productId: "8801",
  quantity: 1,
  inventoryItemId,
});
const ordersToCheck = [
  {
    orderNumber: "SHOP-101",
    soldAt: "2026-12-21T15:30:00.000Z",
    reasons: ["unmapped"],
    items: [item("Umbreon", "Neo Discovery · 13/75 · Near Mint", null)],
    moreItems: 0,
  },
  {
    orderNumber: "SHOP-102",
    soldAt: "2026-12-21T14:30:00.000Z",
    reasons: ["in-check"],
    items: [item("Charizard", "Base Set · 4/102 · Near Mint", "itm_1")],
    moreItems: 0,
  },
];

function salesApi(check: typeof ordersToCheck = []) {
  const writes: unknown[] = [];
  let enabled = false;
  let orders = check;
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
    toCheck: { count: orders.length, orders },
  });
  const sentBody = async <T>(req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
  };
  async function respond(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://stand-in");
    if (url.pathname === "/api/auth/session")
      return json(res, {
        actor: {
          userId: "usr_demo",
          accountId: "acc_demo",
          roleKey: "seller",
          permissions: ["channels.view", "channels.manage", "orders.view", "orders.manage", "inventory.view"],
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
        const sent = await sentBody<{ enabled: boolean }>(req);
        writes.push(sent);
        enabled = sent.enabled;
      }
      return json(res, state());
    }
    if (url.pathname === connection + "/orders-to-check" && req.method === "POST") {
      const sent = await sentBody<{ orderNumber: string }>(req);
      writes.push(sent);
      orders = orders.filter((order) => order.orderNumber !== sent.orderNumber);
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
    await expect(page.getByText("Orders waiting to record")).toBeVisible();
    await expect(page.getByText("Orders to check", { exact: false })).toHaveCount(0);
    await expect(page.getByText(/caught up/i)).toHaveCount(0);
    const width = page.viewportSize()?.width ?? 1280;
    expect(await page.locator("html").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({ path: test.info().outputPath(shot + "-on-" + width + ".png"), fullPage: true });

    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(writes).toEqual([{ enabled: true }, { enabled: false }]);
  });
}

async function answerOrders(page: Page, shot: string, scripted: boolean) {
  const { server, writes } = salesApi(ordersToCheck);
  await withLocalMarketplace(page, server, async (origin) => {
    const here = origin + "/account/channels/cards";
    await page.goto(here);
    const umbreon = page.getByRole("listitem").filter({ hasText: "SHOP-101" });
    const charizard = page.getByRole("listitem").filter({ hasText: "SHOP-102" });
    await expect(page.getByRole("heading", { name: "Orders to check: 2" })).toBeInViewport();
    await expect(umbreon).toContainText("Neo Discovery · 13/75 · Near Mint");
    await expect(umbreon.getByRole("link", { name: "Match your TCGplayer listings" })).toHaveAttribute(
      "href",
      "/account/inventory/tcgplayer-listings",
    );
    await expect(umbreon.getByRole("button")).toHaveText(["Done"]);
    await expect(charizard.getByRole("button")).toHaveText(["Take it out of stock", "Already counted"]);
    const width = page.viewportSize()?.width ?? 1280;
    expect(await page.locator("html").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({ path: test.info().outputPath(shot + "-" + width + ".png"), fullPage: true });

    await charizard.getByRole("button", { name: "Take it out of stock" }).click();
    await expect(page.getByRole("heading", { name: "Orders to check: 1" })).toBeVisible();
    await expect(charizard).toHaveCount(0);
    // With a script the orders change in place; without one the page comes back at them.
    await expect(page).toHaveURL(scripted ? here : here + "#orders-to-check");
    await umbreon.getByRole("button", { name: "Done" }).click();
    await expect(page.getByText("Orders to check", { exact: false })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Automatic sales" })).toBeVisible();
    expect(writes).toEqual([
      { orderNumber: "SHOP-102", outcome: "record" },
      { orderNumber: "SHOP-101", outcome: "handled" },
    ]);
  });
}

test("seller answers the TCGplayer orders to check in place @marketplace-seller @browser-e2e-seed", async ({
  page,
}) => {
  test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
  await answerOrders(page, "orders-to-check", true);
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test("seller answers the TCGplayer orders to check on a phone @marketplace-seller @browser-e2e-seed", async ({
    page,
  }) => {
    test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
    await answerOrders(page, "orders-to-check-phone", true);
  });
});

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
  test("seller answers the TCGplayer orders to check with plain form posts @marketplace-seller @browser-e2e-seed", async ({
    page,
  }) => {
    test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
    await answerOrders(page, "orders-to-check-no-script", false);
  });
});
