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

type Count = { rowId: string; pickedQuantity: number; shortageQuantity: number };
const items = [
  { rowId: "luffy", bin: "A-02", itemTitle: "Monkey D. Luffy", sku: "900987650", quantity: 3, refusedQuantity: 1 },
  { rowId: "zoro", bin: "A-03", itemTitle: "Roronoa Zoro", sku: "900987651", quantity: 2, refusedQuantity: 0 },
];

// Exercise the binary built by the marketplace job, without changing the shared seller seed.
// Only the API is a stand-in. It keeps counts by revision as Fulfillment does: a save names the
// revision it was made against, changes only the rows it sends, and is refused once another
// device saved first. `hold` keeps the next save's answer until the test releases it.
function pickApi({ rows = 1, catchingUp = true } = {}) {
  // Past the named cards, plain one-copy cards fill a list longer than one page of rows.
  const filler = Array.from({ length: Math.max(0, rows - items.length) }, (_, i) => ({
    rowId: "card" + i,
    bin: "B-" + String(i).padStart(3, "0"),
    itemTitle: "Filler card " + i,
    sku: String(900990000 + i),
    quantity: 1,
    refusedQuantity: 0,
  }));
  const listed = [...items, ...filler].slice(0, rows);
  let reads = catchingUp ? 0 : 1;
  let version = 0;
  const saved = new Map<string, Count>();
  const writes: Count[][] = [];
  let gate: Promise<void> | undefined;
  const state = {
    writes,
    saved,
    /** Saves waiting on `hold`. */
    pending: 0,
    /** The next save waits until the returned release is called. */
    hold() {
      let release = () => {};
      gate = new Promise<void>((resolve) => (release = resolve));
      return release;
    },
    /** Another device saves first. */
    elsewhere(count: Count) {
      saved.set(count.rowId, count);
      version++;
    },
  };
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
      const resume = saved.size
        ? [{ recordIds: orders.map((o) => o.recordId), references: orders.map((o) => o.externalOrderReference) }]
        : [];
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
    const { recordIds, counts, revision } = JSON.parse(body) as {
      recordIds: string[];
      counts?: Count[];
      revision?: string;
    };
    if (recordIds.join(",") !== "first,second") return json({ error: { code: "selection_unavailable" } }, 409);
    if (counts) {
      const waiting = gate;
      gate = undefined;
      state.pending++;
      await waiting;
      state.pending--;
      if (revision !== "rev-" + version) return json({ error: { code: "progress_changed" } }, 409);
      writes.push(counts);
      if (counts.length) {
        for (const count of counts) saved.set(count.rowId, count);
        version++;
      }
    }
    const drawn = listed.map((item) => {
      const count = saved.get(item.rowId);
      const picked = count?.pickedQuantity ?? 0;
      const short = count?.shortageQuantity ?? item.refusedQuantity;
      return {
        ...item,
        locationCode: "Main",
        condition: "Near Mint",
        printing: "Normal",
        language: "English",
        orderReferences: orders.map((order) => order.externalOrderReference),
        pickedQuantity: picked,
        shortageQuantity: short,
        shortage: short ? { reason: "One copy is missing.", nextAction: "Review stock before packing." } : null,
        allocations: [
          { externalOrderReference: "SHOP-31", packageNumber: 1, quantity: item.quantity - 1 },
          { externalOrderReference: "SHOP-32", packageNumber: 1, quantity: 1 },
        ],
      };
    });
    const sum = (pick: (row: (typeof drawn)[number]) => number) => drawn.reduce((total, row) => total + pick(row), 0);
    const quantity = sum((row) => row.quantity);
    const picked = sum((row) => row.pickedQuantity);
    const short = sum((row) => row.shortageQuantity);
    json({
      orderCount: 2,
      revision: "rev-" + version,
      packageCount: 2,
      blockedCount: 0,
      quantity,
      status: short ? "short" : picked === quantity ? "picked" : "ready",
      remainingQuantity: quantity - picked - short,
      pickedQuantity: picked,
      shortageQuantity: short,
      nextAction: "Review the missing copy before packing.",
      rows: drawn,
    });
  }
  const server = createServer((req, res) => {
    void respond(req, res).catch(() => res.destroy());
  });
  return { server, state };
}

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback port.");
  return address.port;
}

async function withSeller(
  page: Page,
  run: (origin: string, api: ReturnType<typeof pickApi>["state"]) => Promise<void>,
  options?: Parameters<typeof pickApi>[0],
) {
  const reservation = createServer();
  const port = await listen(reservation);
  const { server: api, state } = pickApi(options);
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
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    );
    await run(origin, state);
    expect(errors).toEqual([]);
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
    // Where each copy goes is on the row from the start.
    await expect(page.getByText("Order SHOP-31 · Package 1 · Quantity: 2")).toBeVisible();
    const picked = page.getByRole("spinbutton", { name: /Picked for Monkey/ });
    const missing = page.getByRole("spinbutton", { name: /Missing for Monkey/ });
    await picked.fill("3");
    await expect(page.getByText(/cannot exceed/)).toBeVisible();
    await missing.fill("1");
    await picked.fill("2");
    await expect(page.getByText(/cannot exceed/)).toBeHidden();
    await expect(page.getByText("Done, 1 missing")).toBeVisible();
    await page.goto(origin + "/account/sales/shipments/pick-list");
    await expect(page.getByText("Orders SHOP-31 and SHOP-32")).toBeVisible();
    await page.getByRole("button", { name: "Resume picking" }).click();
    await expect(picked).toHaveValue("2");
    await expect(page.getByText("Done, 1 missing")).toBeVisible();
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
    await page.getByRole("button", { name: "Print view" }).click();
    await expect(page.getByRole("button", { name: "Print pick list" })).toBeVisible();
    await expect(search).toHaveValue("SHOP-32");
    await expect(page.getByText("Main · A-02", { exact: true })).toBeVisible();
    await page.emulateMedia({ media: "print" });
    await expect(page.getByText(/SHOP-32 · Package 1 · Quantity: 1/)).toBeVisible();
    await page.emulateMedia({ media: "screen" });
    await page.getByRole("button", { name: "Update list" }).first().click();
    await page.setViewportSize({ width: 390, height: 844 });
    await picked.fill("0");
    await missing.fill("");
    await page.getByRole("button", { name: "Picked all" }).click();
    await expect(picked).toHaveValue("0");
    await missing.fill("1");
    await page.getByRole("button", { name: "Picked all" }).click();
    await expect(picked).toHaveValue("2");
    // Progress stays in view at the bottom of a phone screen.
    const footer = page.getByRole("status").filter({ hasText: "Done, 1 missing" });
    await expect(footer).toBeInViewport();
    expect(await page.locator("html").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  });
}

// A count typed while an earlier save is still on its way is saved too, whether that save's answer
// comes before the new count's pause ends or after; a save refused because another device saved
// first drops the save queued behind it and puts every count back to the latest, so moving to the
// next items afterwards sends nothing typed before the picker saw them. Counts cannot change while
// the next items are on their way, and a save never applies a search still being typed. Each is
// checked again from a fresh load.
async function exerciseSavesOnTheirWay(page: Page) {
  await withSeller(
    page,
    async (origin, api) => {
      const luffy = page.getByRole("spinbutton", { name: /Picked for Monkey/ });
      const zoro = page.getByRole("spinbutton", { name: /Picked for Roronoa/ });
      const open = async () => {
        await page.goto(origin + "/account/sales/shipments/pick-list");
        const resume = page.getByRole("button", { name: "Resume picking" });
        await (api.saved.size ? resume : page.getByRole("button", { name: "Start picking" })).click();
        await expect(luffy).toBeVisible();
      };
      const savedAs = (rowId: string) => api.saved.get(rowId)?.pickedQuantity;
      await open();
      // The answer comes back before the second count's pause ends.
      const sent = () => expect.poll(() => api.pending, { timeout: 5000 }).toBe(1);
      let release = api.hold();
      await luffy.fill("1");
      await sent();
      await zoro.fill("1");
      release();
      await expect.poll(() => savedAs("zoro"), { timeout: 5000 }).toBe(1);
      expect(savedAs("luffy")).toBe(1);
      // The second count's pause ends while the first save is still on its way.
      release = api.hold();
      await luffy.fill("2");
      await sent();
      await zoro.fill("2");
      await page.waitForTimeout(900);
      release();
      await expect.poll(() => savedAs("zoro"), { timeout: 5000 }).toBe(2);
      expect(savedAs("luffy")).toBe(2);
      // Only changed rows are sent.
      expect(api.writes.every((write) => write.length === 1)).toBe(true);
      await open();
      await expect(luffy).toHaveValue("2");
      await expect(zoro).toHaveValue("2");
      // Another device saves first: the refused save's answer is the latest list, and the count
      // queued behind it is not sent over counts the picker has not seen.
      api.elsewhere({ rowId: "luffy", pickedQuantity: 0, shortageQuantity: 2 });
      const before = api.writes.length;
      release = api.hold();
      await luffy.fill("1");
      await sent();
      await zoro.fill("0");
      await page.waitForTimeout(900);
      release();
      await expect(page.getByText(/Counts changed on another device/)).toBeVisible();
      await expect(luffy).toHaveValue("0");
      await expect(zoro).toHaveValue("2");
      await page.waitForTimeout(1500);
      expect(api.writes.length).toBe(before);
      release = api.hold();
      await page.getByRole("button", { name: "Next items" }).click();
      await sent();
      await expect(luffy).not.toBeEditable();
      await expect(zoro).not.toBeEditable();
      release();
      await expect(page.getByText("Items 101–102 of 102")).toBeVisible();
      expect(api.writes.slice(before)).toEqual([[]]);
      expect(savedAs("luffy")).toBe(0);
      expect(savedAs("zoro")).toBe(2);
      await open();
      await expect(luffy).toHaveValue("0");
      await expect(zoro).toHaveValue("2");
      // A search typed but not yet asked for does not change the rows a save draws: Picked all on
      // one row saves with the rows on the page, so a count typed on a row the search would hide
      // stays in view and is saved once that answer is in. Update list then applies the search.
      const search = page.getByRole("searchbox", { name: /Find an item/ });
      await search.fill("Monkey");
      release = api.hold();
      await page.getByRole("button", { name: "Picked all" }).first().click();
      await sent();
      await zoro.fill("1");
      release();
      await expect.poll(() => savedAs("zoro"), { timeout: 5000 }).toBe(1);
      expect(savedAs("luffy")).toBe(1);
      await expect(zoro).toHaveValue("1");
      await expect(page.getByText("Items 1–100 of 102")).toBeVisible();
      await expect(search).toHaveValue("Monkey");
      await search.press("Enter");
      await expect(zoro).toBeHidden();
      await expect(luffy).toHaveValue("1");
      await open();
      await expect(luffy).toHaveValue("1");
      await expect(zoro).toHaveValue("1");
    },
    { rows: 102, catchingUp: false },
  );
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
  test("seller's counts typed while a save is on its way are saved, and never over another device's @marketplace-seller @browser-e2e-seed", async ({
    page,
  }) => {
    test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
    await exerciseSavesOnTheirWay(page);
  });
}
