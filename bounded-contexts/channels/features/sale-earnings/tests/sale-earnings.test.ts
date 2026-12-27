import { ROLE_PERMISSIONS } from "@chase-sets/auth-context";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { findMcpTool } from "@chase-sets/platform-runtime/mcp-contracts";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { ChannelsApiEnv } from "../../../api";
import type { HistoricalOrder } from "../../tcgplayer-orders/domain/history";
import { createSaleEarningsMcpHandlers } from "../api/mcp";
import { saleEarningsRoutes } from "../api/route";
import { createSaleEarnings, saleEarningsPermissions, type SaleEarningsServices } from "../api/runtime";
import { createStampCost, parseStampCost } from "../api/stamp-cost";
import {
  fitsStampedLetter,
  saleCost,
  saleEarnings,
  summarizeEarnings,
  type ChannelSale,
  type SaleCost,
} from "../domain/earnings";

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
const sale = (over: Partial<ChannelSale> = {}): ChannelSale => ({
  channel: "ebay",
  orderNumber: "SHOP-1",
  soldAt: "2026-12-01T10:00:00Z",
  quantity: 2,
  gross: 2150,
  fees: 280,
  refund: 0,
  ...over,
});
const known: SaleCost = { cents: 700, estimated: false, uncostedItemId: null };

describe("what a sale earned", () => {
  it("takes fees, postage and cost off what the order came to", () => {
    expect(saleEarnings(sale(), 501, known)).toMatchObject({
      quantity: 2,
      earned: 669,
      missing: [],
      estimated: false,
    });
  });

  it("names each missing part, takes off only what is known, and never calls it zero", () => {
    expect(saleEarnings(sale({ fees: null }), null, { ...known, cents: null, uncostedItemId: "item-1" })).toMatchObject(
      {
        fees: null,
        postage: null,
        cost: null,
        earned: 2150,
        missing: ["fees", "postage", "cost"],
        uncostedItemId: "item-1",
      },
    );
    expect(saleEarnings(sale({ gross: null }), 501, known)).toMatchObject({ earned: null, missing: ["total"] });
    // A refund nobody could read is missing, and the sale waits outside the total.
    const unread = saleEarnings(sale({ refund: null }), 501, known);
    expect(unread).toMatchObject({ refund: null, earned: 669, missing: ["refund"], estimated: false });
    expect(summarizeEarnings([unread])).toMatchObject({ completeCount: 0, refund: 0, missing: { refund: 1 } });
  });

  it("can be a loss, and is an estimate once part of it was refunded", () => {
    expect(saleEarnings(sale({ refund: 2150 }), 501, known)).toMatchObject({ earned: -1481, estimated: true });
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
      saleEarnings(sale(), 501, known),
      saleEarnings(sale({ orderNumber: "SHOP-2" }), null, known),
    ]);
    expect(total).toMatchObject({ orderCount: 2, completeCount: 1, gross: 2150, cost: 700, earned: 669 });
    expect(total.missing).toEqual({ total: 0, refund: 0, fees: 0, postage: 1, cost: 0 });
  });
});

const identity = JSON.stringify(["tcgplayer-order-line/v1", "SHOP-1", "33", "55"]);
const taken = { identity, item_id: "item-1", event_id: "evt-1", complete: true };
const database = (orders: readonly HistoricalOrder[], lines = [taken], ebay: readonly unknown[] = []) => ({
  query: vi.fn(async (sql: string) => ({
    rows: sql.includes("channel_order_history")
      ? orders.map((facts) => ({ facts }))
      : sql.includes("channel_connections")
        ? [
            { connection_id: "conn-ebay", provider_key: "ebay" },
            { connection_id: "conn-old", provider_key: "tcgplayer" },
            { connection_id: "conn-now", provider_key: "tcgplayer" },
          ]
        : sql.includes("channels_ebay_order_lines")
          ? ebay
          : lines,
  })),
});

/** What the seller said a stamped letter costs. */
const stamp = (cents: number | null = null) => ({ read: async () => cents });

describe("the earnings read", () => {
  it("matches the label to the connection that has it and shows money in dollars", async () => {
    const readOrderPostage = vi.fn(async () => [null, 501]);
    const readSoldStockCosts = vi.fn(async () => new Map([["evt-1", { cents: "700", estimated: false }]]));
    const earnings = createSaleEarnings(
      database([order()]) as never,
      { readOrderPostage, readSoldStockCosts },
      stamp(),
    );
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
        stamp(78),
      ).read({ tenantId: "tnt_1", accountId: "acc_1", days: 30, offset: 0 });
    for (const events of [
      ["evt-1", "evt-2"],
      ["evt-1", "evt-2", "evt-1"],
    ]) {
      expect((await read(events)).items).toMatchObject([{ cost: null, postage: "6.21", missing: ["cost"] }]);
    }
    expect((await read(["evt-1", "evt-1"])).items).toMatchObject([{ cost: "7.00", missing: [] }]);
  });

  it("lists eBay and TCGplayer sales together, newest first, each with its own label", async () => {
    const line = { itemId: "item-2", eventId: "evt-2", complete: true };
    const totals = { gross: 1900, fees: 252, refund: 0, quantity: 1 };
    const ebay = [
      { order_id: "11-2", sold_at: new Date("2026-12-02T10:00:00Z"), quantity: 1, totals, lines: [line] },
      // Two more units of this order sold stock kept elsewhere.
      {
        order_id: "11-1",
        sold_at: new Date("2026-11-30T10:00:00Z"),
        quantity: 1,
        totals: { ...totals, refund: null, quantity: 3 },
        lines: [line],
      },
      // Read before order totals were kept.
      { order_id: "11-0", sold_at: new Date("2026-11-29T10:00:00Z"), quantity: 1, totals: null, lines: [line] },
    ];
    const readOrderPostage = vi.fn(async ({ orders }: { orders: readonly { externalOrderReference: string }[] }) =>
      orders.map(({ externalOrderReference }) => (externalOrderReference === "SHOP-1" ? null : 400)),
    );
    const readSoldStockCosts = async () =>
      new Map(["evt-1", "evt-2"].map((event) => [event, { cents: "700", estimated: false }]));
    const view = await createSaleEarnings(
      database([order()], [taken], ebay) as never,
      { readOrderPostage, readSoldStockCosts },
      stamp(78),
    ).read({ tenantId: "tnt_1", accountId: "acc_1", days: 30, offset: 0 });
    expect(view.items).toMatchObject([
      { channel: "ebay", orderNumber: "11-2", soldAt: "2026-12-02T10:00:00.000Z", earned: "5.48", missing: [] },
      { channel: "tcgplayer", orderNumber: "SHOP-1", refund: "0.00", cost: "7.00", missing: ["postage"] },
      { channel: "ebay", orderNumber: "11-1", quantity: 3, refund: null, cost: null, missing: ["refund", "cost"] },
      {
        channel: "ebay",
        orderNumber: "11-0",
        quantity: 1,
        refund: null,
        earned: null,
        missing: ["total", "refund", "fees", "cost"],
      },
    ]);
    expect(view).toMatchObject({ orderCount: 4, completeCount: 1, earned: "5.48" });
    expect(readOrderPostage.mock.calls[0]![0].orders.map((asked) => Object.values(asked))).toEqual([
      ["conn-ebay", "ebay", "11-2"],
      ["conn-old", "tcgplayer", "SHOP-1"],
      ["conn-now", "tcgplayer", "SHOP-1"],
      ["conn-ebay", "ebay", "11-1"],
      ["conn-ebay", "ebay", "11-0"],
    ]);
  });

  it("adds the seller's own Chase Sets orders, with the postage and stock their record says", async () => {
    const line = { itemId: "item-1", eventId: "evt-1", complete: true };
    const own = {
      orderNumber: "CS-1",
      soldAt: "2026-12-02T10:00:00.000Z",
      quantity: 1,
      gross: 2150,
      fees: 280,
      refund: 0,
      postage: 501,
      lines: [line],
    };
    const readChaseSetsSales = vi.fn(async () => [
      own,
      // Paid but not shipped: nothing it still waits for is taken for a stamped letter or for free.
      { ...own, orderNumber: "CS-2", soldAt: "2026-11-30T10:00:00.000Z", postage: null, lines: [null] },
    ]);
    const readOrderPostage = vi.fn(async ({ orders }: { orders: readonly unknown[] }) =>
      orders.map(() => "none" as const),
    );
    const readSoldStockCosts = async () => new Map([["evt-1", { cents: "700", estimated: false }]]);
    const view = await createSaleEarnings(
      database([order()]) as never,
      { readChaseSetsSales, readOrderPostage, readSoldStockCosts },
      stamp(78),
    ).read({ tenantId: "tnt_1", accountId: "acc_1", days: 30, offset: 0 });
    expect(readChaseSetsSales).toHaveBeenCalledWith({ accountId: "acc_1", days: 30, limit: 10_001 });
    expect(view.items).toMatchObject([
      { channel: "chase-sets", orderNumber: "CS-1", postage: "5.01", cost: "7.00", earned: "6.69", missing: [] },
      { channel: "tcgplayer", orderNumber: "SHOP-1", postage: "0.78", stamped: true },
      { channel: "chase-sets", orderNumber: "CS-2", stamped: false, earned: "18.70", missing: ["postage", "cost"] },
    ]);
    expect(view).toMatchObject({ orderCount: 3, completeCount: 2, stampCount: 1 });
    // Fulfillment is asked about channel orders only.
    expect(readOrderPostage.mock.calls[0]![0].orders).toHaveLength(2);
  });

  it("without Inventory and Fulfillment, says those parts are not known", async () => {
    const view = await createSaleEarnings(database([order()]) as never, {}, stamp(78)).read({
      tenantId: "tnt_1",
      accountId: "acc_1",
      days: 7,
      offset: 0,
    });
    expect(view.items[0]).toMatchObject({ postage: null, cost: null, missing: ["postage", "cost"] });
    expect(view).toMatchObject({ completeCount: 0, earned: "0.00", stampCount: 0 });
  });

  it("counts a shipped order with no label at what the seller says a stamped letter costs", async () => {
    const orders = [
      order(),
      order({ orderNumber: "SHOP-2", status: "shipped" }),
      // Not sent yet, tracked from $50, and too many cards for one letter.
      order({ orderNumber: "SHOP-3", status: "ready" }),
      order({ orderNumber: "SHOP-4", gross: 5000 }),
      order({ orderNumber: "SHOP-5", lines: [{ ...order().lines[0]!, quantity: 21 }] }),
      // Its label is still being bought, or its postage may still come back.
      order({ orderNumber: "SHOP-6" }),
      order({ orderNumber: "SHOP-7" }),
    ];
    const labels: Record<string, readonly (number | "none" | null)[]> = {
      "SHOP-6": ["none", null],
      "SHOP-7": ["none", 501],
    };
    const line = { itemId: "item-1", eventId: "evt-1", complete: true };
    const ebayOrder = (order_id: string, left_open_list: boolean, refund = 0) => ({
      order_id,
      sold_at: new Date("2026-12-02T10:00:00Z"),
      quantity: 1,
      totals: { gross: 1900, fees: 252, refund, quantity: 1 },
      lines: [line],
      left_open_list,
    });
    const ebay = [ebayOrder("11-1", true), ebayOrder("11-2", false), ebayOrder("11-3", true, 1900)];
    const read = (cents: number | null) =>
      createSaleEarnings(
        database(orders, [taken], ebay) as never,
        {
          readOrderPostage: async ({ orders: asked }) =>
            asked.map(
              ({ connectionId, externalOrderReference }) =>
                (labels[externalOrderReference] ?? ["none", "none"])[connectionId === "conn-now" ? 1 : 0]!,
            ),
          readSoldStockCosts: async () => new Map([["evt-1", { cents: "700", estimated: false }]]),
        },
        stamp(cents),
      ).read({ tenantId: "tnt_1", accountId: "acc_1", days: 30, offset: 0 });
    const postage = (view: Awaited<ReturnType<typeof read>>) =>
      Object.fromEntries(view.items.map((item) => [item.orderNumber, item.postage]));
    const never = { "SHOP-3": null, "SHOP-4": null, "SHOP-5": null, "SHOP-6": null, "11-2": null, "11-3": null };

    const set = await read(78);
    expect(postage(set)).toEqual({ ...never, "SHOP-1": "0.78", "SHOP-2": "0.78", "SHOP-7": "5.01", "11-1": "0.78" });
    // Stock costs are recorded for SHOP-1 and 11-1 only, so those two are complete once postage is.
    expect(set).toMatchObject({ stampCost: "0.78", stampCount: 3, completeCount: 2, estimated: true });
    const stamped = set.items.filter((item) => item.stamped).map((item) => [item.orderNumber, item.estimated]);
    expect(stamped).toEqual([
      ["11-1", true],
      ["SHOP-1", true],
      ["SHOP-2", true],
    ]);

    // Until the seller says, nothing is assumed, and the same sales are counted as waiting for it.
    const unset = await read(null);
    expect(postage(unset)).toEqual({ ...never, "SHOP-1": null, "SHOP-2": null, "SHOP-7": "5.01", "11-1": null });
    expect(unset).toMatchObject({ stampCost: null, stampCount: 3, completeCount: 0 });
    expect(unset.items.some((item) => item.stamped)).toBe(false);
  });

  it("pages the sales while the total covers the whole period", async () => {
    const orders = Array.from({ length: 45 }, (_, index) => order({ orderNumber: `SHOP-${index}` }));
    const earnings = createSaleEarnings(database(orders) as never, {}, stamp());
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
    app.route("/sale-earnings", saleEarningsRoutes({ read, saveStampCost: vi.fn() }));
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

describe("the stamped letter cost", () => {
  const all = ["orders.view", "inventory.view", "payouts.view", "channels.manage"];
  function setup() {
    const { eventStore: store } = createInMemoryEventStore();
    const costs = createStampCost(store);
    const put = (body: unknown, { permissions = all, forAccountId = "acc_1" } = {}) => {
      const accountId = "acc_1";
      const app = new Hono<ChannelsApiEnv>();
      app.use("*", async (c, next) => {
        c.set("actor", { accountId, permissions } as never);
        c.set("context", { tenantId: "tnt_1", audit: { performedByUserId: "usr_1", forAccountId } } as never);
        return next();
      });
      app.route("/", saleEarningsRoutes({ read: vi.fn(), saveStampCost: costs.save }));
      return app.request("/stamp-cost", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    };
    return { store, costs, put };
  }

  it("is kept for the seller's own account, and an empty answer stops using it", async () => {
    const { store, costs, put } = setup();
    expect(await costs.read("acc_1")).toBeNull();
    const saved = await put({ amount: "0.78" });
    expect([saved.status, await saved.json()]).toEqual([200, { stampCost: "0.78" }]);
    expect([await costs.read("acc_1"), await costs.read("acc_2")]).toEqual([78, null]);
    await put({ amount: "0.78" });
    expect(await store.readAll()).toHaveLength(1);
    expect(await (await put({ amount: null })).json()).toEqual({ stampCost: null });
    expect(await costs.read("acc_1")).toBeNull();
  });

  it.each([{}, null, [], { amount: "" }, { amount: "0" }, { amount: "-1" }, { amount: "10.01" }, { amount: 0.78 }])(
    "refuses %j and saves nothing",
    async (body) => {
      const { store, put } = setup();
      expect((await put(body)).status).toBe(400);
      expect(await store.readAll()).toHaveLength(0);
    },
  );

  it("is saved only by someone who can read earnings and manage channels, for the account they act for", async () => {
    const { store, put } = setup();
    for (const missing of all) {
      const permissions = all.filter((permission) => permission !== missing);
      expect((await put({ amount: "0.78" }, { permissions })).status).toBe(403);
    }
    expect((await put({ amount: "0.78" }, { forAccountId: "acc_2" })).status).toBe(403);
    expect(await store.readAll()).toHaveLength(0);
  });

  it.each([
    ["another account's", "channels.stamp-cost.set", 78, "acc_2"],
    ["another kind of", "channels.stamp-cost.other", 78, "acc_1"],
    ["an unreadable", "channels.stamp-cost.set", "78", "acc_1"],
  ])("never uses %s saved figure", async (_, eventType, cents, forAccountId) => {
    const { store, costs } = setup();
    await store.appendToStream({
      streamId: "channels.stamp-cost-acc_1",
      expectedVersion: "any",
      context: { tenantId: "tnt_1", audit: { performedByUserId: "usr_1", forAccountId } } as never,
      events: [{ eventType, payload: { cents } }],
    });
    await expect(costs.read("acc_1")).rejects.toThrow("cannot be read");
  });

  it("reads an amount of at most ten dollars, and fits only an order one letter could hold", () => {
    expect(["0.01", "10.00", "10.01", "x"].map(parseStampCost)).toEqual([1, 1000, undefined, undefined]);
    const fits = (over: Partial<ChannelSale>) => fitsStampedLetter(sale(over));
    expect([fits({}), fits({ gross: 4999, quantity: 20 })]).toEqual([true, true]);
    expect([fits({ gross: 5000 }), fits({ quantity: 21 }), fits({ gross: null })]).toEqual([false, false, false]);
  });
});

describe("the earnings tool", () => {
  const all = ["orders.view", "inventory.view", "payouts.view"];
  function call(args: Record<string, unknown>, permissions: readonly string[] = all) {
    const read = vi.fn<SaleEarningsServices["read"]>((input) =>
      createSaleEarnings(database([order()]) as never, {}, stamp()).read(input),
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
