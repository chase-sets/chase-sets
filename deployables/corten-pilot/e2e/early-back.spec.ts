import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { expect, test, type Route } from "@playwright/test";
import { withLocalMarketplace } from "./support/local-marketplace";
import { onCortenMarketplace, onDeployedMarketplace } from "./support/system";

// Back pressed while the next page is still loading. Browse has another shell than the selling
// pages, so the visit ends in a full load of an address written in the old document, and Back is a
// move within that document. The API is a stand-in; one image holds the page's `load`.

const connection = "/api/channels/connections/cards";
const held = "/held-until-back.png";

function sellerApi() {
  const json = (res: ServerResponse, body: unknown, status = 200) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    const { pathname } = new URL(req.url ?? "/", "http://stand-in");
    if (pathname === "/api/auth/session")
      return json(res, {
        actor: {
          userId: "usr_demo",
          accountId: "acc_demo",
          roleKey: "seller",
          permissions: ["channels.view", "channels.manage"],
        },
      });
    if (pathname === connection)
      return json(res, {
        connectionId: "cards",
        providerKey: "tcgplayer",
        environment: "production",
        status: "active",
        createdAt: "2026-12-01T12:00:00.000Z",
        allowedActions: ["pause", "disconnect"],
      });
    if (pathname === connection + "/listing-differences")
      return json(res, {
        providerKey: "tcgplayer",
        comparedAt: "2026-12-22T17:05:00.000Z",
        total: 0,
        otherCount: 0,
        rows: [],
      });
    return json(res, { error: { code: "not_found", message: "Not found." } }, 404);
  });
}

test.use({ viewport: { width: 390, height: 844 } });

test("Back before the next page has loaded shows the page it names @marketplace-seller @browser-e2e-seed", async ({
  page,
}) => {
  test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
  await withLocalMarketplace(page, sellerApi(), async (origin) => {
    const waiting: Route[] = [];
    await page.route("**" + held, (route) => void waiting.push(route));
    await page.addInitScript((src) => {
      if (location.pathname !== "/search") return;
      const image = new Image();
      image.hidden = true;
      image.src = src;
      document.documentElement.append(image);
    }, held);

    const differences = origin + "/account/channels/cards/differences";
    const title = page.getByRole("heading", { level: 1, name: "Listings that differ on TCGplayer" });
    await page.goto(differences);
    await expect(title).toBeVisible();

    await page.getByRole("link", { name: "Browse", exact: true }).click();
    await expect(page).toHaveURL(origin + "/search");
    await expect(title).toHaveCount(0);
    await expect.poll(() => waiting.length).toBeGreaterThan(0);
    await page.waitForFunction(() => "__hydratedAt" in window);
    expect(await page.evaluate(() => document.readyState)).toBe("interactive");

    await page.goBack({ waitUntil: "commit" });
    await expect(page).toHaveURL(differences);
    await expect(title).toBeVisible();
    await expect(page).toHaveTitle(/differ/i);
    await Promise.all(waiting.map((route) => route.abort().catch(() => undefined)));
  });
});
