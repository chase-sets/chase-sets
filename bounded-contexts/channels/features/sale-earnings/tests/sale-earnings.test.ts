import { ROLE_PERMISSIONS } from "@chase-sets/auth-context";
import { findMcpTool } from "@chase-sets/platform-runtime/mcp-contracts";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { ChannelsApiEnv } from "../../../api";
import type { HistoricalOrder } from "../../tcgplayer-orders/domain/history";
import { createSaleEarningsMcpHandlers } from "../api/mcp";
import { saleEarningsRoutes } from "../api/route";
import { createSaleEarnings, saleEarningsPermissions, type SaleEarningsServices } from "../api/runtime";
import { saleCost, saleEarnings, summarizeEarnings, type SaleCost } from "../domain/earnings";

const order = (over: Partial<HistoricalOrder> = {}): HistoricalOrder => ({
  orderNumber: "SHOP-1",
  soldAt: "2026-12-01T10:00:00Z",
  status: "completed",
  lines: [{ productId: "33", skuId: "55", quantity: 2, unitPriceAmount: "10.00" }],
  gross: 2150,
  fees: 280,
  shipping: 150,
  refund: null,
  ...over,
});
const known: SaleCost = { cents: 700, estimated: false, uncostedItemId: null };

describe("what a sale earned", () => {
  it("takes fees, postage and cost off what the order came to", () => {
    expect(saleEarnings(order(), 501, known)).toMatchObject({
      quantity: 2,
      earned: 669,
      missing: [],
      estimated: false,
    });
  });

  it("names each missing part, takes off only what is known, and never calls it zero", () => {
    expect(
      saleEarnings(order({ fees: null }), null, { ...known, cents: null, uncostedItemId: "item-1" }),
    ).toMatchObject({
      fees: null,
      postage: null,
      cost: null,
      earned: 2150,
      missing: ["fees", "postage", "cost"],
      uncostedItemId: "item-1",
    });
    expect(saleEarnings(order({ gross: null }), 501, known)).toMatchObject({ earned: null, missing: ["total"] });
  });

  it("can be a loss, and is an estimate once part of it was refunded", () => {
    expect(saleEarnings(order({ refund: 2150 }), 501, known)).toMatchObject({ earned: -1481, estimated: true });
  });

  it("knows the cost only when every unit's cost is known", () => {
    const line = { itemId: "item-1", eventId: "evt-1", complete: true };
    const other = { itemId: "item-2", eventId: "evt-2", complete: true };
    const costs = new Map([
      ["evt-1", { cents: "500", estimated: true }],
      ["evt-2", { cents: null, estimated: false }],
    ]);
    expect(saleCost([line], costs)).toEqual({ cents: 500, estimated: true, uncostedItemId: null });
    expect(saleCost([line, other], costs)).toEqual({ cents: null, estimated: false, uncostedItemId: "item-2" });
    const nothingToRecord = { cents: null, estimated: false, uncostedItemId: null };
    expect(saleCost([line, null], costs)).toEqual(nothingToRecord);
    expect(saleCost([{ ...line, complete: false }], costs)).toEqual(nothingToRecord);
    expect(saleCost([{ ...line, eventId: "evt-unknown" }], costs)).toEqual(nothingToRecord);
    expect(saleCost([], costs)).toEqual(nothingToRecord);
  });

  it("adds up only complete sales and says how many it left out", () => {
    const total = summarizeEarnings([
      saleEarnings(order(), 501, known),
      saleEarnings(order({ orderNumber: "SHOP-2" }), null, known),
    ]);
    expect(total).toMatchObject({ orderCount: 2, completeCount: 1, gross: 2150, cost: 700, earned: 669 });
    expect(total.missing).toEqual({ total: 0, fees: 0, postage: 1, cost: 0 });
  });
});

const identity = JSON.stringify(["tcgplayer-order-line/v1", "SHOP-1", "33", "55"]);
const taken = { identity, item_id: "item-1", event_id: "evt-1", complete: true };
const database = (orders: readonly HistoricalOrder[], lines = [taken]) => ({
  query: vi.fn(async (sql: string) => ({
    rows: sql.includes("channel_order_history")
      ? orders.map((facts) => ({ facts }))
      : sql.includes("channel_connections")
        ? [{ connection_id: "conn-old" }, { connection_id: "conn-now" }]
        : lines,
  })),
});

describe("the earnings read", () => {
  it("matches the label to the connection that has it and shows money in dollars", async () => {
    const readOrderPostage = vi.fn(async () => [null, 501]);
    const readSoldStockCosts = vi.fn(async () => new Map([["evt-1", { cents: "700", estimated: false }]]));
    const earnings = createSaleEarnings(database([order()]) as never, { readOrderPostage, readSoldStockCosts });
    const view = await earnings.read({ tenantId: "tnt_1", accountId: "acc_1", days: 30, offset: 0 });
    expect(view).toMatchObject({ orderCount: 1, completeCount: 1, earned: "6.69", limited: false, next: null });
    expect(view.items).toMatchObject([{ gross: "21.50", fees: "2.80", postage: "5.01", cost: "7.00", earned: "6.69" }]);
    expect(readSoldStockCosts).toHaveBeenCalledWith("acc_1", [{ itemId: "item-1", eventId: "evt-1", complete: true }]);
    expect(readOrderPostage).toHaveBeenCalledWith({
      tenantId: "tnt_1",
      accountId: "acc_1",
      orders: ["conn-old", "conn-now"].map((connectionId) => ({
        connectionId,
        providerKey: "tcgplayer",
        externalOrderReference: "SHOP-1",
      })),
    });
  });

  it("does not guess the cost when two connections recorded the line against different stock", async () => {
    const readOrderPostage = vi.fn(async () => [120, 501]);
    const readSoldStockCosts = vi.fn(
      async () =>
        new Map([
          ["evt-1", { cents: "700", estimated: false }],
          ["evt-2", { cents: "900", estimated: false }],
          ["evt-3", { cents: "800", estimated: false }],
        ]),
    );
    const read = (events: readonly string[]) =>
      createSaleEarnings(
        database(
          [order()],
          events.map((event_id) => ({ ...taken, event_id })),
        ) as never,
        { readOrderPostage, readSoldStockCosts },
      ).read({ tenantId: "tnt_1", accountId: "acc_1", days: 30, offset: 0 });
    for (const events of [
      ["evt-1", "evt-2"],
      ["evt-1", "evt-2", "evt-1"],
    ]) {
      expect((await read(events)).items).toMatchObject([{ cost: null, postage: "6.21", missing: ["cost"] }]);
    }
    expect((await read(["evt-1", "evt-1"])).items).toMatchObject([{ cost: "7.00", missing: [] }]);
  });
  it("without Inventory and Fulfillment, says those parts are not known", async () => {
    const view = await createSaleEarnings(database([order()]) as never, {}).read({
      tenantId: "tnt_1",
      accountId: "acc_1",
      days: 7,
      offset: 0,
    });
    expect(view.items[0]).toMatchObject({ postage: null, cost: null, missing: ["postage", "cost"] });
    expect(view).toMatchObject({ completeCount: 0, earned: "0.00" });
  });

  it("pages the sales while the total covers the whole period", async () => {
    const orders = Array.from({ length: 45 }, (_, index) => order({ orderNumber: `SHOP-${index}` }));
    const earnings = createSaleEarnings(database(orders) as never, {});
    const read = (offset: number) => earnings.read({ tenantId: "tnt_1", accountId: "acc_1", days: 90, offset });
    expect(await read(0)).toMatchObject({ orderCount: 45, previous: null, next: 20 });
    const last = await read(40);
    expect(last).toMatchObject({ orderCount: 45, previous: 20, next: null });
    expect(last.items).toHaveLength(5);
  });
});

describe("the earnings route", () => {
  const all = ["orders.view", "inventory.view", "payouts.view"];
  function ask(path: string, permissions: readonly string[] = all) {
    const read = vi.fn<SaleEarningsServices["read"]>(async () => ({ days: 30 }) as never);
    const app = new Hono<ChannelsApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", { accountId: "acc_1", permissions } as never);
      c.set("context", { tenantId: "tnt_1" } as never);
      return next();
    });
    app.route("/sale-earnings", saleEarningsRoutes({ read }));
    return { read, response: app.request(`/sale-earnings${path}`) };
  }

  it("reads the last 30 days of the caller's own account and is never cached", async () => {
    const { read, response } = ask("");
    expect((await response).status).toBe(200);
    expect((await response).headers.get("Cache-Control")).toBe("no-store");
    expect(read).toHaveBeenCalledWith({ tenantId: "tnt_1", accountId: "acc_1", days: 30, offset: 0 });
  });

  it.each(all)("refuses someone without %s", async (missing) => {
    const { read, response } = ask(
      "",
      all.filter((permission) => permission !== missing),
    );
    expect((await response).status).toBe(403);
    expect(read).not.toHaveBeenCalled();
  });

  it.each(["?days=31", "?days=", "?offset=-1", "?offset=1.5", "?offset=x", "?offset=10001"])(
    "refuses %s",
    async (query) => {
      const { read, response } = ask(query);
      expect((await response).status).toBe(400);
      expect(read).not.toHaveBeenCalled();
    },
  );
});

describe("the earnings tool", () => {
  const all = ["orders.view", "inventory.view", "payouts.view"];
  function call(args: Record<string, unknown>, permissions: readonly string[] = all) {
    const read = vi.fn<SaleEarningsServices["read"]>((input) =>
      createSaleEarnings(database([order()]) as never, {}).read(input),
    );
    const tool = createSaleEarningsMcpHandlers({ read })["channels.get-sale-earnings"]!;
    const actor = { tenantId: "tnt_1", accountId: "acc_1", permissions };
    return { read, answer: (async () => tool({ actor, arguments: args } as never))() };
  }

  it("reads the caller's own account and answers in the shape the catalog publishes", async () => {
    const { read, answer } = call({ accountId: "acc_1", days: 7, offset: 0 });
    const found = (await answer) as Record<string, unknown>;
    expect(read).toHaveBeenCalledWith({ tenantId: "tnt_1", accountId: "acc_1", days: 7, offset: 0 });
    const published = findMcpTool("channels.get-sale-earnings")!;
    expect(published.permissionBoundary.requiredPermissions).toEqual(saleEarningsPermissions);
    expect(Object.keys(found).sort()).toEqual([...published.outputSchema!.required!].sort());
    const [sale] = found.items as Record<string, unknown>[];
    expect(Object.keys(sale!).sort()).toEqual([...published.outputSchema!.properties.items!.items!.required!].sort());
  });

  it("reads the last 30 days when no period is asked for", async () => {
    const { read, answer } = call({ accountId: "acc_1" });
    await answer;
    expect(read).toHaveBeenCalledWith({ tenantId: "tnt_1", accountId: "acc_1", days: 30, offset: 0 });
  });

  // The page also needs channels.view. No agent scope grants it, so the tool cannot ask for it; this keeps the two
  // open to the same people.
  it("is open only to roles that can open the page", () => {
    const roles = Object.values(ROLE_PERMISSIONS).map((permissions) => new Set<string>(permissions));
    const allowed = roles.filter((role) => saleEarningsPermissions.every((permission) => role.has(permission)));
    expect(allowed).not.toHaveLength(0);
    expect(allowed.every((role) => role.has("channels.view"))).toBe(true);
  });

  it.each(all)("refuses someone without %s", async (missing) => {
    const { read, answer } = call(
      { accountId: "acc_1" },
      all.filter((permission) => permission !== missing),
    );
    await expect(answer).rejects.toThrow(missing);
    expect(read).not.toHaveBeenCalled();
  });

  it.each([{}, { accountId: "acc_2" }, { accountId: "acc_1", days: 31 }, { accountId: "acc_1", offset: -1 }])(
    "refuses %j",
    async (args) => {
      const { read, answer } = call(args);
      await expect(answer).rejects.toThrow();
      expect(read).not.toHaveBeenCalled();
    },
  );
});
