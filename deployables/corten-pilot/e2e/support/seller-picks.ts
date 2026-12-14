import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { signInWithPassword } from "./auth";
import { marketplaceBrowserE2eSellerCredentials } from "./seed-contract";
import { onCortenMarketplace, onDeployedMarketplace } from "./system";

const path = "/api/marketplace/account/sales/channel-picks";
// The same binary the marketplace browser gate builds and runs (scripts/dev-system-config.mjs).
const marketplaceBinary =
  process.env.CORTEN_MARKETPLACE_BINARY?.trim() ||
  fileURLToPath(
    new URL(
      "../../target/debug/corten-pilot-marketplace" + (process.platform === "win32" ? ".exe" : ""),
      import.meta.url,
    ),
  );
const orders = [
  { recordId: "first", externalOrderReference: "SHOP-31", quantity: 2 },
  { recordId: "second", externalOrderReference: "SHOP-32", quantity: 1 },
];

// Exercise the binary built by the marketplace job, without changing the shared seller seed.
// Only the API is a stand-in. Its first queue read is deliberately behind the projection.
function pickApi() {
  let reads = 0;
  let saved: number | undefined;
  async function respond(req: IncomingMessage, res: ServerResponse) {
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.url === "/api/auth/session")
      return json({
        actor: {
          userId: "usr_demo",
          accountId: "acc_demo",
          roleKey: "seller",
          permissions: ["fulfillment.view", "fulfillment.manage"],
        },
      });
    if (req.url === path + "/ready") {
      if (++reads === 1) {
        res.setHeader("Retry-After", "2");
        return json({ error: { code: "pick_summary_catching_up" } }, 503);
      }
      const resume =
        saved === undefined
          ? []
          : [{ recordIds: orders.map((o) => o.recordId), references: orders.map((o) => o.externalOrderReference) }];
      return json({
        orderCount: 2,
        quantity: 3,
        blockedCount: 0,
        blocked: [],
        items: orders,
        nextCursor: null,
        resume,
      });
    }
    if (req.url !== path + "/session" || req.method !== "POST") return json({}, 404);
    let body = "";
    for await (const chunk of req) body += chunk;
    const { recordIds, counts, detail, revision } = JSON.parse(body);
    if (recordIds.join(",") !== "first,second") return json({ error: { code: "selection_unavailable" } }, 409);
    if (counts && revision !== "demo-revision") return json({ error: { code: "progress_changed" } }, 409);
    if (counts) saved = counts[0].pickedQuantity;
    const picked = saved ?? 0;
    const row = {
      rowId: "luffy",
      locationCode: "Main",
      bin: "A-02",
      itemTitle: "Monkey D. Luffy",
      sku: "900987650",
      condition: "Near Mint",
      printing: "Normal",
      language: "English",
      orderReferences: orders.map((order) => order.externalOrderReference),
      quantity: 3,
      pickedQuantity: picked,
      shortageQuantity: 1,
      refusedQuantity: 1,
      shortage: { reason: "One copy is missing.", nextAction: "Review stock before packing." },
      allocations:
        detail === "all" || detail === "luffy" ? orders.map((order) => ({ ...order, packageNumber: 1 })) : [],
    };
    json({
      orderCount: 2,
      revision: "demo-revision",
      packageCount: 2,
      blockedCount: 0,
      quantity: 3,
      status: "short",
      remainingQuantity: 2 - picked,
      pickedQuantity: picked,
      shortageQuantity: 1,
      nextAction: "Review the missing copy before packing.",
      rows: [row],
    });
  }
  return createServer((req, res) => {
    void respond(req, res).catch(() => res.destroy());
  });
}

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback port.");
  return address.port;
}

async function withSeller(page: Page, run: (origin: string) => Promise<void>) {
  const reservation = createServer();
  const port = await listen(reservation);
  const api = pickApi();
  const apiPort = await listen(api);
  const origin = "http://127.0.0.1:" + port;
  reservation.close();
  await once(reservation, "close");
  const child = spawn(marketplaceBinary, [], {
    windowsHide: true,
    stdio: "ignore",
    env: {
      SystemRoot: process.env.SystemRoot,
      HOST: "127.0.0.1",
      PORT: String(port),
      PUBLIC_PROTO: "http",
      MARKETPLACE_WEB_ORIGIN: origin,
      CHASE_SETS_MARKETPLACE_INDEXING: "off",
      CHASE_SETS_INTERNAL_API_ORIGIN: "http://127.0.0.1:" + apiPort,
    },
  });
  try {
    await once(child, "spawn");
    await expect
      .poll(
        async () =>
          fetch(origin + "/health/ready").then(
            (r) => r.ok,
            () => false,
          ),
        { timeout: 15000 },
      )
      .toBe(true);
    await page.context().addCookies([{ name: "chase_sets_session", value: "synthetic-pick-test", url: origin }]);
    await run(origin);
  } finally {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const closed = once(child, "close");
      child.kill();
      await closed;
    }
    api.closeAllConnections();
    api.close();
  }
}

async function exerciseSellerPicks(page: Page) {
  await withSeller(page, async (origin) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    );
    await page.goto(origin + "/account/sales/shipments/pick-list");
    await expect(page.getByText(/Getting your orders ready/)).toBeVisible();
    const order = page.getByRole("checkbox", { name: /SHOP-32/ });
    await expect(order).toBeChecked();
    await order.uncheck();
    await order.check();
    await page.getByRole("button", { name: "Start picking" }).click();
    await expect(page.getByText("2 left to pick")).toBeVisible();
    // Counts save as they change, so only the search and view button stays.
    await expect(page.getByRole("button", { name: "Update list" })).toHaveCount(1);
    const picked = page.getByRole("spinbutton", { name: /Picked for Monkey/ });
    const missing = page.getByRole("spinbutton", { name: /Missing for Monkey/ });
    await picked.fill("3");
    await expect(page.getByText(/cannot exceed/)).toBeVisible();
    await missing.fill("1");
    await picked.fill("2");
    await expect(page.getByText(/cannot exceed/)).toBeHidden();
    await expect(page.getByText("Done, 1 missing")).toBeVisible();
    await page.goto(origin + "/account/sales/shipments/pick-list");
    await page.getByRole("button", { name: "Check packages before packing" }).click();
    await expect(picked).toHaveValue("2");
    await expect(page.getByText("Order SHOP-31 · Package 1 · Quantity: 2")).toBeVisible();
    await page.goto(origin + "/account/sales/shipments/pick-list");
    await page.getByRole("button", { name: "Resume picking" }).click();
    await expect(picked).toHaveValue("2");
    await page.getByRole("button", { name: "Show packages", exact: true }).click();
    await expect(page.getByText("Done, 1 missing")).toBeVisible();
    await expect(page.getByText("Order SHOP-31 · Package 1 · Quantity: 2")).toBeVisible();
    await expect(page.getByText("Order SHOP-32 · Package 1 · Quantity: 1")).toBeVisible();
    const search = page.getByRole("searchbox", { name: /Find an item/ });
    await search.fill("no-match");
    await search.press("Enter");
    await expect(page.getByText(/No items match/)).toBeVisible();
    await search.fill("SHOP-32");
    await page.getByRole("combobox", { name: "View", exact: true }).selectOption("pictures");
    await search.press("Enter");
    await expect(page.getByRole("article")).toBeVisible();
    await expect(picked).toHaveValue("2");
    await page.getByRole("button", { name: /Show all packages/ }).click();
    await expect(page.getByRole("button", { name: "Print pick list" })).toBeVisible();
    await expect(search).toHaveValue("SHOP-32");
    await expect(page.getByText(/SHOP-31 · Package 1 · Quantity: 2/)).toBeVisible();
    await page.emulateMedia({ media: "print" });
    await expect(page.getByText(/SHOP-32 · Package 1 · Quantity: 1/)).toBeVisible();
    await page.emulateMedia({ media: "screen" });
    await page.setViewportSize({ width: 390, height: 844 });
    await picked.fill("0");
    await missing.fill("");
    await page.getByRole("button", { name: "Picked all" }).click();
    await expect(picked).toHaveValue("0");
    await missing.fill("1");
    await page.getByRole("button", { name: "Picked all" }).click();
    await expect(page.getByRole("button", { name: /Show all packages/ })).toBeVisible();
    await expect(picked).toHaveValue("2");
    expect(await page.locator("html").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(errors).toEqual([]);
  });
}

export function registerSellerPickTests() {
  test("seller opens the ready pick queue from shipping @marketplace-seller @browser-e2e-seed @mobile", async ({
    page,
  }) => {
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
  test("seller picks two orders, checks a shortage and prints the split @marketplace-seller @browser-e2e-seed", async ({
    page,
  }) => {
    test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
    await exerciseSellerPicks(page);
  });
}
