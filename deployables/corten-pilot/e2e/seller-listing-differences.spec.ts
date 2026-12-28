import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { expect, test, type Page } from "@playwright/test";
import { withLocalMarketplace } from "./support/local-marketplace";
import { onCortenMarketplace, onDeployedMarketplace } from "./support/system";

// The listings that differ on a channel (issue 13363): the connection's page says how many, and the
// list settles the changed ones together or one at a time, with the ones that may have sold apart.
// On eBay the page also shows what ended there. Only the API is a stand-in; nothing reaches a channel.

const connection = "/api/channels/connections/cards";

function differencesApi(provider: "tcgplayer" | "ebay" = "tcgplayer") {
  const ebay = provider === "ebay";
  const writes: { decision: string; keys: string[] }[] = [];
  const row = (key: string, title: string, there: [string, number], here: [string, number]) => ({
    key,
    title,
    detail: "Base Set · Near Mint · Unlimited Holofoil",
    currency: "USD",
    onChannel: { price: there[0], quantity: there[1] },
    inChaseSets: { price: here[0], quantity: here[1] },
    maybeSold: !ebay && there[1] < here[1],
    ...(ebay ? { listingId: "lst_" + key } : {}),
  });
  let rows = [
    row("charizard", "Charizard", ["1200.00", 1], ["999.50", 1]),
    row("pikachu", "Pikachu", ["4.00", 9], ["4.00", 3]),
    row("blastoise", "Blastoise", ["80.00", 1], ["80.00", 2]),
  ];
  let ended = ebay
    ? [
        {
          key: "umbreon",
          title: "Umbreon",
          detail: "Neo Discovery · Lightly Played",
          endedAt: "2026-12-22T16:40:00.000Z",
        },
      ]
    : [];
  const json = (res: ServerResponse, body: unknown, status = 200) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  async function respond(req: IncomingMessage, res: ServerResponse) {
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
    if (url.pathname === connection)
      return json(res, {
        connectionId: "cards",
        providerKey: provider,
        environment: "production",
        status: "active",
        createdAt: "2026-12-01T12:00:00.000Z",
        allowedActions: ["pause", "disconnect"],
      });
    if (url.pathname === connection + "/listing-differences") {
      if (req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const sent = JSON.parse(Buffer.concat(chunks).toString("utf8")) as (typeof writes)[number];
        writes.push(sent);
        const before = rows.length + ended.length;
        rows = rows.filter((each) => !sent.keys.includes(each.key));
        ended = ended.filter((each) => !sent.keys.includes(each.key));
        const settled = before - rows.length - ended.length;
        const sending = ebay && sent.decision === "restore" ? { sending: true } : {};
        return json(res, { settled, changed: sent.keys.length - settled, ...sending });
      }
      return json(res, {
        providerKey: provider,
        comparedAt: "2026-12-22T17:05:00.000Z",
        total: rows.length,
        otherCount: 0,
        rows,
        ...(ebay ? { ended: { total: ended.length, rows: ended } } : {}),
      });
    }
    return json(res, { error: { code: "not_found", message: "Not found." } }, 404);
  }
  return { server: createServer((req, res) => void respond(req, res)), writes };
}

async function settleAll(page: Page, shot: string) {
  const { server, writes } = differencesApi();
  await withLocalMarketplace(page, server, async (origin) => {
    await page.goto(origin + "/account/channels/cards");
    await expect(page.getByText("3 listings differ on TCGplayer")).toBeVisible();
    await page.screenshot({ path: test.info().outputPath(shot + "-banner.png"), fullPage: true });
    await page.getByRole("link", { name: "Review differences" }).click();
    await expect(page).toHaveURL(origin + "/account/channels/cards/differences");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Listings that differ on TCGplayer");
    expect(await page.locator("html").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({ path: test.info().outputPath(shot + "-list.png"), fullPage: true });

    // One action settles the changed listings and never the one that may have sold.
    await page.getByRole("button", { name: "Use Chase Sets values for all 2" }).click();
    await expect(page.getByText("2 listings get their Chase Sets price and quantity at your next sync.")).toBeVisible();
    expect(writes).toEqual([{ decision: "restore", keys: ["charizard", "pikachu"] }]);
    await expect(page.getByRole("heading", { name: "Charizard" })).toHaveCount(0);

    // Without a script the notice stays over the page's foot, and the last choice scrolls clear of it.
    await page.mouse.move(100, 300);
    await page.mouse.wheel(0, 2000);
    await page.getByRole("group", { name: "Blastoise" }).getByRole("button", { name: "Leave as is" }).click();
    await expect(page.getByText("1 listing left as is.")).toBeVisible();
    expect(writes[1]).toEqual({ decision: "keep", keys: ["blastoise"] });
    await expect(page.getByText("Nothing needs an answer.", { exact: false })).toBeVisible();
    await expect(page).toHaveURL(origin + "/account/channels/cards/differences");
    await page.screenshot({ path: test.info().outputPath(shot + "-settled.png"), fullPage: true });
  });
}

async function settleEbay(page: Page, shot: string) {
  const { server, writes } = differencesApi("ebay");
  await withLocalMarketplace(page, server, async (origin) => {
    await page.goto(origin + "/account/channels/cards");
    await expect(page.getByText("4 listings differ on eBay")).toBeVisible();
    await page.getByRole("link", { name: "Review differences" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Listings that differ on eBay");
    await expect(page.getByText("eBay offers more than Chase Sets would.", { exact: false })).toHaveCount(1);
    await expect(page.getByRole("link", { name: "Change it in Chase Sets" }).first()).toHaveAttribute(
      "href",
      "/account/listings/lst_charizard",
    );
    expect(await page.locator("html").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({ path: test.info().outputPath(shot + "-list.png"), fullPage: true });

    await page.getByRole("button", { name: "Use Chase Sets values for all 3" }).click();
    await expect(page.getByText("3 listings get their Chase Sets price and quantity in a few minutes.")).toBeVisible();
    // Every listing left ended there, which is not the same as nothing to answer.
    await expect(page.getByText("Nothing needs an answer.", { exact: false })).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath(shot + "-ended.png"), fullPage: true });
    // The one-time notice stays over the page's foot without a script, and the last choice scrolls clear of it.
    await page.locator("html").evaluate((el) => el.scrollTo(0, el.scrollHeight));
    await page.getByRole("button", { name: "Got it: Umbreon" }).click();
    await expect(page.getByText("1 listing left as is.")).toBeVisible();
    await expect(page.getByText("Nothing needs an answer.", { exact: false })).toBeVisible();
    expect(writes).toEqual([
      { decision: "restore", keys: ["charizard", "pikachu", "blastoise"] },
      { decision: "keep", keys: ["umbreon"] },
    ]);
  });
}

test("seller settles what changed and ended on eBay @marketplace-seller @browser-e2e-seed", async ({ page }) => {
  test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
  await settleEbay(page, "differences-ebay-desktop");
});

test("seller settles listings that differ on TCGplayer @marketplace-seller @browser-e2e-seed", async ({ page }) => {
  test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
  await settleAll(page, "differences-desktop");
});

test.describe("on a phone without a script", () => {
  test.use({ javaScriptEnabled: false, viewport: { width: 360, height: 740 } });
  test("seller settles listings that differ with plain form posts @marketplace-seller @browser-e2e-seed", async ({
    page,
  }) => {
    test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
    await settleAll(page, "differences-phone");
  });
  test("seller settles what changed and ended on eBay with plain form posts @marketplace-seller @browser-e2e-seed", async ({
    page,
  }) => {
    test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
    await settleEbay(page, "differences-ebay-phone");
  });
});
