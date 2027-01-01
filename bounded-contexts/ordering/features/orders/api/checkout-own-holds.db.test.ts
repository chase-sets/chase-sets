import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import {
  createPostgresEventStore,
  eventCorePostgresSchemaSql,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import type { AccountId, OrderId } from "@chase-sets/primitives/typed-ids";
import { module as orderingModule } from "../../../index";
import { OrderingDomainError } from "../domain/common";
import { claimOrderSource } from "./order-source-claims";
import { assertPlanPurchaseLimits } from "./purchase-limits";
import type { OrderingApiEnv } from "../../../api";
import { createAccountPurchaseOrderRoutes } from "./route";
import type { CheckoutBuyerReader, CheckoutHoldReader } from "./runtime";
import {
  context,
  createCheckpointStore,
  createOrderingOrderRuntimeForTest,
  productMeasureForCandidate,
  shipFromAddress,
  shippingAddress,
} from "./runtime-test-harness";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["ordering"] as const;
const buyer = context.audit.forAccountId;
const seller = "acc_seller" as AccountId;
const nothingFulfillable = "No checkout lines are currently fulfillable.";

type Hold = Readonly<{ holdId: string; quantity: number; itemId?: string; status?: string }>;
type Line = Readonly<{ quantity: number; locked?: boolean; listingId?: string }>;

describeDb("a checkout's own holds on Postgres", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, contextNames, "ordering_checkout_own_holds");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.ordering.query(orderingModule.schemaSql);
    await pools.ordering.query(eventCorePostgresSchemaSql);
    await pools.ordering.query(
      "INSERT INTO ordering_account_pages (account_id, display_name, status) VALUES ($1, 'Seller', 'active')",
      [seller],
    );
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  async function stock(
    total: number,
    options: Readonly<{
      cap?: number;
      maxUnitsPerCustomerAccount?: number;
      feeLocks?: readonly unknown[];
      listings?: readonly string[];
    }> = {},
  ) {
    await pools.ordering.query(
      `INSERT INTO ordering_inventory_item_inputs
         (item_id, seller_account_id, catalog_catalog_item_id, product_id, total_quantity, updated_at, last_stream_version)
       VALUES ('inv_card', $1, 'cat_card', 'cat_card::', $2, now(), 1)`,
      [seller, total],
    );
    await pools.ordering.query(
      `INSERT INTO ordering_market_listing_inputs
         (listing_id, seller_account_id, inventory_item_id, catalog_catalog_item_id, product_id, item_title,
          ship_from_code, ship_from_address, product_measure_snapshot, price_amount, price_currency_code,
          listing_stream_version, marketplace_sales_fee_unit_amount, seller_net_unit_amount, terms_resolved_at,
          quantity_cap, max_units_per_customer_account, fee_locks, status, updated_at)
       SELECT listing_id, $1, 'inv_card', 'cat_card', 'cat_card::', 'Card', 'CHI', $2::jsonb, $3::jsonb, 150, 'USD',
          1, 1, 149, now(), $4, $5, $6::jsonb, 'active', now()
       FROM unnest($7::text[]) AS listing_id`,
      [
        seller,
        JSON.stringify(shipFromAddress),
        JSON.stringify(productMeasureForCandidate({ catalogItemId: "cat_card", productId: "cat_card::" } as never)),
        options.cap ?? 10,
        options.maxUnitsPerCustomerAccount ?? null,
        JSON.stringify(options.feeLocks ?? []),
        options.listings ?? ["lst_card"],
      ],
    );
  }

  /** The holds Ordering has projected so far. */
  async function projected(...holds: readonly Hold[]) {
    for (const hold of holds) {
      await pools.ordering.query(
        `INSERT INTO ordering_inventory_hold_inputs
           (hold_id, item_id, seller_account_id, quantity, status, updated_at, last_stream_version)
         VALUES ($1, $2, $3, $4, $5, now(), 1)`,
        [hold.holdId, hold.itemId ?? "inv_card", seller, hold.quantity, hold.status ?? "active"],
      );
    }
  }

  const reservation = (hold: Hold) => ({
    holdId: hold.holdId,
    sellerAccountId: seller,
    inventoryItemId: hold.itemId ?? "inv_card",
    quantity: hold.quantity,
  });

  /** Checkout's answer: only `chk_own`, asked for by its buyer, has these holds. */
  const ownedBy =
    (...holds: readonly Hold[]): CheckoutHoldReader =>
    async ({ checkoutSessionId, buyerAccountId }) =>
      checkoutSessionId === "chk_own" && buyerAccountId === buyer ? holds.map(reservation) : [];

  function runtime(
    checkoutHoldReader?: CheckoutHoldReader,
    checkoutBuyerReader?: CheckoutBuyerReader,
    db: PgTransactionalPool = pools.ordering,
  ) {
    return createOrderingOrderRuntimeForTest({
      db,
      eventStore: createPostgresEventStore({ pool: pools.ordering }),
      checkpointStore: createCheckpointStore(),
      shippingQuotePolicy: {
        quote: () => ({ shippingOption: "standard", baseAmount: "4.99", discountAmount: "0.00", chargeAmount: "4.99" }),
      },
      checkoutHoldReader,
      checkoutBuyerReader,
    });
  }

  function checkout(
    lines: readonly Line[] = [{ quantity: 1 }],
    overrides: Readonly<{
      checkoutSessionId?: string;
      buyerAccountId?: AccountId;
      sourceType?: "cart-checkout" | "buy-now";
    }> = {},
  ) {
    return {
      buyerAccountId: buyer,
      checkoutSessionId: "chk_own",
      sourceType: "cart-checkout" as const,
      shippingOption: "standard" as const,
      shippingAddress,
      lines: lines.map((line, index) => ({
        listingId: line.locked ? (line.listingId ?? "lst_card") : null,
        cartLineId: `cli_${index}`,
        catalogItemId: "cat_card",
        productId: "cat_card::",
        itemTitle: "Card",
        itemSubtitle: null,
        selectedOptions: [],
        productSummary: null,
        quantity: line.quantity,
        fulfillmentMode: line.locked ? ("locked-listing" as const) : ("optimize" as const),
        lockedListingId: line.locked ? (line.listingId ?? "lst_card") : null,
      })),
      ...overrides,
    };
  }

  /** What each created order asked Inventory for. */
  async function reservationRequests() {
    const created = await pools.ordering.query<{
      payload: { reservationRequests: readonly { quantity: number; holdId: string | null }[] };
    }>("SELECT payload FROM event_store_events WHERE event_type = 'ordering.order.created' ORDER BY global_position");
    return created.rows.map((row) =>
      row.payload.reservationRequests.map(({ quantity, holdId }) => ({ quantity, holdId: holdId ?? null })),
    );
  }

  const feeLock = (marketplaceSalesFeeUnitAmount: string, sellerNetUnitAmount: string, unitCount = 1) => ({
    unitCount,
    marketplaceSalesFeeUnitAmount,
    sellerNetUnitAmount,
  });

  const own = { holdId: "hld_own", quantity: 1 };
  const other = { holdId: "hld_other", quantity: 1 };

  for (const sourceType of ["cart-checkout", "buy-now"] as const) {
    for (const locked of [true, false]) {
      it(`previews and confirms the last copy it holds (${sourceType}, ${locked ? "locked" : "optimized"} line)`, async () => {
        await stock(1);
        await projected(own);
        const orders = runtime(ownedBy(own));
        const params = checkout([{ quantity: 1, locked }], { sourceType });

        const preview = await orders.previewCheckoutFulfillment(params);
        expect(preview.readyLineKeys).toEqual(["cli_0"]);
        const result = await orders.createOrdersFromCheckout(
          { ...params, fulfillmentPreviewRevision: preview.revision },
          context,
        );

        expect(result.orderIds).toHaveLength(1);
        expect(await reservationRequests()).toEqual([[{ quantity: 1, holdId: "hld_own" }]]);
        // Confirming again returns the same order.
        expect((await orders.createOrdersFromCheckout(params, context)).orderIds).toEqual(result.orderIds);
        expect(await reservationRequests()).toHaveLength(1);
      });
    }
  }

  it("previews the same revision and uses the same hold whether or not the hold has reached Ordering", async () => {
    await stock(1);
    const orders = runtime(ownedBy(own));
    const before = await orders.previewCheckoutFulfillment(checkout());
    await projected(own);
    expect(await orders.previewCheckoutFulfillment(checkout())).toEqual(before);
    await pools.ordering.query("DELETE FROM ordering_inventory_hold_inputs");
    await orders.createOrdersFromCheckout(checkout(), context);
    expect(await reservationRequests()).toEqual([[{ quantity: 1, holdId: "hld_own" }]]);
  });

  it("confirms again after its first attempt was interrupted before creating an order", async () => {
    await stock(1);
    await projected(own);
    await claimOrderSource(pools.ordering, {
      sourceType: "cart-checkout",
      sourceReferenceId: "chk_own",
      buyerAccountId: buyer,
      orderIds: ["ord_interrupted" as OrderId],
    });
    await pools.ordering.query("UPDATE ordering_order_source_claims SET updated_at = now() - interval '1 hour'");
    const result = await runtime(ownedBy(own)).createOrdersFromCheckout(checkout(), context);
    expect(result.orderIds).toHaveLength(1);
    expect(await reservationRequests()).toEqual([[{ quantity: 1, holdId: "hld_own" }]]);
  });

  it.each([0, -1, 1.5, Number.NaN])("refuses a line of %s units and stores nothing", async (quantity) => {
    await stock(3);
    const orders = runtime();
    const whole = "Checkout quantity must be a positive whole number.";
    for (const locked of [true, false]) {
      const lines = [{ quantity: 1 }, { quantity, locked }];
      await expect(orders.previewCheckoutFulfillment(checkout(lines))).rejects.toThrow(whole);
      await expect(orders.createOrdersFromCheckout(checkout(lines), context)).rejects.toThrow(whole);
      await expect(orders.createOrdersFromCheckout(checkout([{ quantity, locked }]), context)).rejects.toThrow(whole);
    }
    const app = new Hono<OrderingApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", {
        accountId: buyer,
        permissions: ["orders.manage"],
      } as unknown as OrderingApiEnv["Variables"]["actor"]);
      c.set("context", context);
      await next();
    });
    app.route("/account", createAccountPurchaseOrderRoutes(orders));
    for (const path of ["/account/purchases/checkout", "/account/purchases/checkout/preview"]) {
      const response = await app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(checkout([{ quantity }])),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: { code: "validation_failed", message: whole } });
    }
    expect((await pools.ordering.query("SELECT 1 FROM ordering_order_source_claims")).rows).toEqual([]);

    // The same checkout still goes through with a quantity that can be sold.
    expect((await orders.createOrdersFromCheckout(checkout(), context)).orderIds).toHaveLength(1);
  });

  it.each([
    [
      "a fee that takes the whole price",
      "price_amount = 200, marketplace_sales_fee_unit_amount = 200, seller_net_unit_amount = 0",
    ],
    ["a fee above the price", "price_amount = 1, marketplace_sales_fee_unit_amount = 2"],
  ])("refuses a listing with %s in words for the buyer, and keeps nothing", async (_, listing) => {
    await stock(3);
    await pools.ordering.query(
      `UPDATE ordering_market_listing_inputs SET shipping_allowance_percentage_bps = 500, ${listing}`,
    );
    await pools.ordering.query(
      "INSERT INTO ordering_seller_order_capacity_inputs (seller_account_id, max_open_orders) VALUES ($1, 1)",
      [seller],
    );
    await expect(runtime().createOrdersFromCheckout(checkout(), context)).rejects.toMatchObject({
      name: "OrderingDomainError",
      message: "Nothing was ordered. This listing can't be bought right now. Choose another one, then try again.",
    });
    expect((await pools.ordering.query("SELECT 1 FROM ordering_order_source_claims")).rows).toEqual([]);
    // The seller was never marked as having no room for another order either.
    expect((await pools.ordering.query("SELECT event_type FROM event_store_events")).rows).toEqual([]);
  });

  it("leaves out only the line whose listing has no address to ship from", async () => {
    await stock(3, { listings: ["lst_card", "lst_nowhere"] });
    await pools.ordering.query(
      `UPDATE ordering_market_listing_inputs SET ship_from_address = '{"city": "Chicago"}', price_amount = 100
       WHERE listing_id = 'lst_nowhere'`,
    );
    const orders = runtime();
    const both = checkout([
      { quantity: 1, locked: true },
      { quantity: 1, locked: true, listingId: "lst_nowhere" },
    ]);
    expect(await orders.previewCheckoutFulfillment(both)).toMatchObject({
      readyLineKeys: ["cli_0"],
      unavailableLines: [{ lineKey: "cli_1", reason: "Locked listing is unavailable." }],
    });

    // A line that may take any listing takes the one that can be shipped, though the other is cheaper.
    const preview = await orders.previewCheckoutFulfillment(checkout());
    expect(preview.sellerGroups.flatMap((group) => group.lines.map((line) => line.listingId))).toEqual(["lst_card"]);
    expect((await orders.createOrdersFromCheckout(checkout(), context)).orderIds).toHaveLength(1);

    await pools.ordering.query("DELETE FROM ordering_market_listing_inputs WHERE listing_id = 'lst_card'");
    expect(await orders.previewCheckoutFulfillment(checkout())).toMatchObject({
      readyLineKeys: [],
      unavailableLines: [{ lineKey: "cli_0", reason: "No active supply can fulfill this product." }],
    });
    const again = checkout(undefined, { checkoutSessionId: "chk_again" });
    await expect(orders.createOrdersFromCheckout(again, context)).rejects.toThrow(nothingFulfillable);
  });

  /** The database, with something happening at the nth read of a listing's supply. */
  function atSupplyRead(nth: number, happens: () => Promise<unknown>): PgTransactionalPool {
    let reads = 0;
    return {
      query: async <Row = Record<string, unknown>>(sql: string, values?: readonly unknown[]) => {
        if (sql.includes("ship_from_address") && ++reads === nth) await happens();
        return pools.ordering.query<Row>(sql, values);
      },
      connect: () => pools.ordering.connect(),
    };
  }

  it.each([true, false])(
    "refuses to order without a line that could be read for the preview but not now (locked line: %s)",
    async (locked) => {
      await stock(3, { listings: ["lst_card", "lst_other"] });
      const asked = checkout([
        { quantity: 1, locked: true, listingId: "lst_other" },
        { quantity: 1, locked },
      ]);
      const { revision, readyLineKeys } = await runtime().previewCheckoutFulfillment(asked);
      expect(readyLineKeys).toEqual(["cli_0", "cli_1"]);

      const losing = atSupplyRead(2, () => Promise.reject(new Error("connection lost")));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      await expect(
        runtime(undefined, undefined, losing).createOrdersFromCheckout(
          { ...asked, fulfillmentPreviewRevision: revision },
          context,
        ),
      ).rejects.toMatchObject({
        name: "OrderingDomainError",
        message: "Fulfillment changed. Review the latest checkout preview before continuing.",
      });
      expect(warn).toHaveBeenCalledWith(
        "[ordering] a checkout line could not be checked",
        expect.objectContaining({ lineKey: "cli_1", error: "connection lost" }),
      );
      warn.mockRestore();
      expect((await pools.ordering.query("SELECT 1 FROM ordering_order_source_claims")).rows).toEqual([]);
      expect(await reservationRequests()).toEqual([]);
    },
  );

  it.each([1, 2, 3, 4, 5, 6])(
    "neither fails nor ships from nowhere when a chosen listing loses its address at read %i",
    async (nth) => {
      await stock(3);
      const asked = checkout([{ quantity: 1, locked: true }]);
      const losing = () =>
        runtime(
          undefined,
          undefined,
          atSupplyRead(nth, () =>
            pools.ordering.query("UPDATE ordering_market_listing_inputs SET ship_from_address = '{}'"),
          ),
        );
      const preview = await losing().previewCheckoutFulfillment(asked);
      expect([...preview.readyLineKeys, ...preview.unavailableLineKeys]).toEqual(["cli_0"]);
      expect(preview.readyLineKeys).toHaveLength(nth === 1 ? 0 : 1);

      await pools.ordering.query("UPDATE ordering_market_listing_inputs SET ship_from_address = $1::jsonb", [
        JSON.stringify(shipFromAddress),
      ]);
      const outcome = await losing()
        .createOrdersFromCheckout(asked, context)
        .then(
          (created) => created.orderIds.length,
          (error: unknown) => error,
        );
      if (outcome !== 1) expect(outcome).toBeInstanceOf(OrderingDomainError);
      const origins = await pools.ordering.query<{ name: string }>(
        `SELECT payload->'shippingOriginSnapshot'->>'name' AS name FROM event_store_events
         WHERE event_type = 'ordering.order.created'`,
      );
      expect(origins.rows).toEqual(outcome === 1 ? [{ name: shipFromAddress.name }] : []);
    },
  );

  it("refuses a destination that lacks a part, and names it", async () => {
    await stock(3);
    const nowhere = { ...checkout(), shippingAddress: { ...shippingAddress, city: " " } };
    await expect(runtime().createOrdersFromCheckout(nowhere, context)).rejects.toMatchObject({
      name: "OrderingDomainError",
      message: "Shipping destination city is required.",
    });
    expect((await pools.ordering.query("SELECT 1 FROM ordering_order_source_claims")).rows).toEqual([]);
  });

  it("creates a checkout's orders for the buyer Checkout recorded, and for nobody else", async () => {
    await stock(3);
    const orders = runtime(undefined, async (checkoutSessionId) => (checkoutSessionId === "chk_own" ? buyer : null));
    const elsewhere = { buyerAccountId: "acc_elsewhere" as AccountId };
    await expect(orders.createOrdersFromCheckout(checkout(undefined, elsewhere), context)).rejects.toThrow(
      "Order source identity is already claimed by another buyer account.",
    );
    expect((await pools.ordering.query("SELECT 1 FROM ordering_order_source_claims")).rows).toEqual([]);
    expect((await orders.createOrdersFromCheckout(checkout(), context)).orderIds).toHaveLength(1);

    // A checkout that Checkout does not know belongs to whoever orders with it first, as before.
    const unknown = { ...elsewhere, checkoutSessionId: "chk_unknown" };
    expect((await orders.createOrdersFromCheckout(checkout(undefined, unknown), context)).orderIds).toHaveLength(1);
  });

  it("finds the orders a checkout became, for its buyer only", async () => {
    await stock(1);
    const orders = runtime();
    const asked = { buyerAccountId: buyer, checkoutSessionId: "chk_own", sourceType: "cart-checkout" as const };
    expect(await orders.findCheckoutOrders(asked)).toEqual({ orderIds: [] });

    const { orderIds } = await orders.createOrdersFromCheckout(checkout(), context);
    expect(orderIds).toHaveLength(1);
    const found = { orderIds, orderedLines: [{ lineKey: "cli_0", quantity: 1 }] };
    expect(await orders.findCheckoutOrders(asked)).toEqual(found);
    for (const elsewhere of [
      { buyerAccountId: "acc_elsewhere" as AccountId },
      { checkoutSessionId: "chk_other" },
      { sourceType: "buy-now" as const },
    ]) {
      expect(await orders.findCheckoutOrders({ ...asked, ...elsewhere })).toEqual({ orderIds: [] });
    }

    // The orders were written and the answer was lost before the claim was completed.
    const claimIs = (status: string) =>
      pools.ordering.query("UPDATE ordering_order_source_claims SET status = $1", [status]);
    await claimIs("pending");
    expect(await orders.findCheckoutOrders(asked)).toEqual(found);
    await claimIs("compensating");
    expect(await orders.findCheckoutOrders(asked)).toEqual({ orderIds: [] });

    // Orders from before the lines were kept: the answer does not say which lines they hold.
    await claimIs("created");
    await pools.ordering.query("UPDATE ordering_order_source_claims SET ordered_lines = NULL");
    expect(await orders.findCheckoutOrders(asked)).toEqual({ orderIds });
    expect(await orders.createOrdersFromCheckout(checkout(), context)).not.toHaveProperty("orderedLines");
  });

  /** The database as an attempt sees it whose first `hidden` reads of a claim come before another attempt commits. */
  function beforeCommitOfClaim(hidden: number): PgTransactionalPool {
    let reads = 0;
    return {
      query: async <Row = Record<string, unknown>>(sql: string, values?: readonly unknown[]) => {
        const result = await pools.ordering.query<Row>(sql, values);
        const readsClaim = sql.trimStart().startsWith("SELECT") && sql.includes("FROM ordering_order_source_claims");
        if (!readsClaim || ++reads > hidden) return result;
        return { ...result, rows: result.rows.map((row) => ({ ...row, status: "pending", ordered_lines: null })) };
      },
      connect: () => pools.ordering.connect(),
    };
  }

  it.each([
    ["find", 1],
    ["create", 1],
    ["create", 2],
  ] as const)(
    "names the ordered lines to an attempt that read the claim before another one committed (%s, %i early reads)",
    async (path, hidden) => {
      await stock(1);
      const { orderIds } = await runtime().createOrdersFromCheckout(checkout(), context);
      const late = runtime(undefined, undefined, beforeCommitOfClaim(hidden));
      const answer =
        path === "find"
          ? await late.findCheckoutOrders({
              buyerAccountId: buyer,
              checkoutSessionId: "chk_own",
              sourceType: "cart-checkout",
            })
          : await late.createOrdersFromCheckout(checkout(), context);
      expect(answer).toMatchObject({ orderIds, orderedLines: [{ lineKey: "cli_0", quantity: 1 }] });
      expect(await reservationRequests()).toHaveLength(1);
    },
  );

  it("finds no order while a checkout's orders are still being created", async () => {
    await claimOrderSource(pools.ordering, {
      sourceType: "cart-checkout",
      sourceReferenceId: "chk_own",
      buyerAccountId: buyer,
      orderIds: ["ord_pending" as OrderId],
    });
    expect(
      await runtime().findCheckoutOrders({
        buyerAccountId: buyer,
        checkoutSessionId: "chk_own",
        sourceType: "cart-checkout",
      }),
    ).toEqual({ orderIds: [] });
  });

  it.each<[string, number, readonly Hold[], readonly Hold[], number, string | null | "refused"]>([
    ["another checkout's hold on the last copy", 1, [other], [], 1, "refused"],
    ["both holds projected on one copy", 1, [own, other], [own], 1, "refused"],
    ["its own hold not projected while another's is", 1, [other], [own], 1, "refused"],
    ["both holds on two copies", 2, [own, other], [own], 1, "hld_own"],
    ["both holds on two copies without owning either", 2, [own, other], [], 1, "refused"],
    [
      "its own hold released while another has the copy",
      1,
      [{ ...own, status: "released" }, other],
      [own],
      1,
      "refused",
    ],
    ["a held copy of another item", 1, [other], [{ ...own, itemId: "inv_elsewhere" }], 1, "refused"],
    ["an own hold smaller than the line", 1, [own], [own], 2, "refused"],
    ["an own hold smaller than the line and too little free stock", 2, [own], [own], 2, "refused"],
    ["an own hold smaller than the line and enough free stock", 3, [own], [own], 2, null],
    ["an own hold larger than the line", 2, [{ ...own, quantity: 2 }], [{ ...own, quantity: 2 }], 1, "refused"],
    [
      "an own hold larger than the line and free stock",
      3,
      [{ ...own, quantity: 2 }],
      [{ ...own, quantity: 2 }],
      1,
      null,
    ],
  ])("counts only what Inventory can still give it: %s", async (_name, total, holds, owned, quantity, expected) => {
    await stock(total);
    await projected(...holds);
    const orders = runtime(ownedBy(...owned));
    for (const locked of [true, false]) {
      const params = checkout([{ quantity, locked }]);
      const preview = await orders.previewCheckoutFulfillment(params);
      expect(preview.readyLineKeys).toEqual(expected === "refused" ? [] : ["cli_0"]);
    }
    const confirmed = orders.createOrdersFromCheckout(checkout([{ quantity }]), context);
    if (expected === "refused") {
      await expect(confirmed).rejects.toThrow(nothingFulfillable);
      expect(await reservationRequests()).toEqual([]);
    } else {
      await confirmed;
      expect(await reservationRequests()).toEqual([[{ quantity, holdId: expected }]]);
    }
  });

  it("counts no hold as the checkout's own when Checkout records none", async () => {
    await stock(1);
    await projected(other);
    for (const orders of [runtime(ownedBy()), runtime()]) {
      for (const params of [checkout([{ quantity: 1 }]), checkout([{ quantity: 1, locked: true }])]) {
        await expect(orders.createOrdersFromCheckout(params, context)).rejects.toThrow(nothingFulfillable);
      }
    }
    expect(await reservationRequests()).toEqual([]);
  });

  it("counts a hold only for the checkout that has it", async () => {
    await stock(1);
    await projected(own);
    const orders = runtime(ownedBy(own));
    for (const elsewhere of [{ buyerAccountId: "acc_elsewhere" as AccountId }, { checkoutSessionId: "chk_other" }]) {
      const params = checkout([{ quantity: 1 }], elsewhere);
      expect((await orders.previewCheckoutFulfillment(params)).readyLineKeys).toEqual([]);
      await expect(orders.createOrdersFromCheckout(params, context)).rejects.toThrow(nothingFulfillable);
    }
    expect(await reservationRequests()).toEqual([]);
  });

  it("reserves free stock when Checkout records no hold", async () => {
    await stock(2);
    await projected(other);
    await runtime(ownedBy()).createOrdersFromCheckout(checkout([{ quantity: 1 }]), context);
    expect(await reservationRequests()).toEqual([[{ quantity: 1, holdId: null }]]);
  });

  it("keeps lines of one product together when one hold covers them", async () => {
    await stock(2);
    const both = { holdId: "hld_both", quantity: 2 };
    await projected(both);
    const orders = runtime(ownedBy(both));
    const params = checkout([{ quantity: 1 }, { quantity: 1 }]);
    expect((await orders.previewCheckoutFulfillment(params)).readyLineKeys).toEqual(["cli_0", "cli_1"]);
    await orders.createOrdersFromCheckout(params, context);
    expect(await reservationRequests()).toEqual([[{ quantity: 2, holdId: "hld_both" }]]);
  });

  for (const locked of [true, false]) {
    for (const reached of [true, false]) {
      it(`orders its last copies from one hold when their fees differ (${locked ? "locked" : "optimized"} line, hold ${reached ? "projected" : "not projected yet"})`, async () => {
        await stock(2, { feeLocks: [feeLock("1.00", "149.00"), feeLock("2.00", "148.00")] });
        const both = { holdId: "hld_both", quantity: 2 };
        if (reached) await projected(both);
        const orders = runtime(ownedBy(both));
        const params = checkout([{ quantity: 2, locked }]);

        const preview = await orders.previewCheckoutFulfillment(params);
        expect(preview.sellerGroups.flatMap((group) => group.lines.map((line) => line.quantity))).toEqual([1, 1]);
        await orders.createOrdersFromCheckout({ ...params, fulfillmentPreviewRevision: preview.revision }, context);
        expect(await reservationRequests()).toEqual([[{ quantity: 2, holdId: "hld_both" }]]);
      });
    }
  }

  const pair = { holdId: "hld_pair", quantity: 2 };
  const twoLocked = [
    { quantity: 1, locked: true },
    { quantity: 1, locked: true },
  ];
  it.each<[string, number, readonly Hold[], readonly Line[], readonly string[], number, string | null]>([
    ["two locked lines and one held copy", 1, [own], twoLocked, ["cli_0"], 1, "hld_own"],
    ["two locked lines and one hold for both", 2, [pair], twoLocked, ["cli_0", "cli_1"], 2, "hld_pair"],
    ["two locked lines and enough free stock", 3, [own], twoLocked, ["cli_0", "cli_1"], 2, null],
    ["two locked lines and one free copy", 1, [], twoLocked, ["cli_0"], 1, null],
    [
      "a locked and an optimized line and one held copy",
      1,
      [own],
      [twoLocked[0]!, { quantity: 1 }],
      ["cli_0"],
      1,
      "hld_own",
    ],
    [
      "an optimized and a locked line and one held copy",
      1,
      [own],
      [{ quantity: 1 }, twoLocked[0]!],
      ["cli_0"],
      1,
      "hld_own",
    ],
    [
      "a locked and an optimized line and one hold for both",
      2,
      [pair],
      [twoLocked[0]!, { quantity: 1 }],
      ["cli_0", "cli_1"],
      2,
      "hld_pair",
    ],
  ])("counts each copy for one line only: %s", async (_name, total, holds, lines, ready, quantity, holdId) => {
    await stock(total);
    await projected(...holds);
    const orders = runtime(ownedBy(...holds));
    const preview = await orders.previewCheckoutFulfillment(checkout(lines));
    expect(preview.readyLineKeys).toEqual(ready);
    expect(preview.unavailableLineKeys).toEqual(["cli_0", "cli_1"].filter((key) => !ready.includes(key)));
    await orders.createOrdersFromCheckout(checkout(lines), context);
    expect(await reservationRequests()).toEqual([[{ quantity, holdId }]]);
  });

  const lockedFor = (quantity: number) => ({ quantity, locked: true });
  it.each<[string, readonly Line[], readonly string[]]>([
    ["one locked line", [lockedFor(3)], ["1 at 2.00", "2 at 1.00"]],
    ["two locked lines", [lockedFor(1), lockedFor(2)], ["1 at 2.00", "2 at 1.00"]],
    ["two locked lines that split a fee", [lockedFor(2), lockedFor(1)], ["1 at 2.00", "1 at 1.00", "1 at 1.00"]],
    ["a locked and an optimized line", [lockedFor(1), { quantity: 2 }], ["1 at 2.00", "2 at 1.00"]],
    ["an optimized and a locked line", [{ quantity: 2 }, lockedFor(1)], ["1 at 2.00", "2 at 1.00"]],
    ["two optimized lines", [{ quantity: 1 }, { quantity: 2 }], ["1 at 2.00", "2 at 1.00"]],
    [
      "a line for each of two listings",
      [lockedFor(1), { ...lockedFor(1), listingId: "lst_second" }],
      ["1 at 2.00", "1 at 2.00"],
    ],
  ])("charges each fee of a listing for no more units than it covers: %s", async (_name, lines, expected) => {
    await stock(3, {
      feeLocks: [feeLock("1.00", "149.00", 2), feeLock("2.00", "148.00")],
      listings: [...new Set(lines.map((line) => line.listingId ?? "lst_card"))],
    });
    const orders = runtime();
    const { revision } = await orders.previewCheckoutFulfillment(checkout(lines));
    await orders.createOrdersFromCheckout({ ...checkout(lines), fulfillmentPreviewRevision: revision }, context);
    const created = await pools.ordering.query<{
      payload: { lines: readonly { marketplaceSalesFeeUnitAmount: string; quantity: number }[] };
    }>("SELECT payload FROM event_store_events WHERE event_type = 'ordering.order.created'");
    expect(
      created.rows.map(({ payload }) =>
        payload.lines.map((line) => `${line.quantity} at ${line.marketplaceSalesFeeUnitAmount}`),
      ),
    ).toEqual([expected]);
  });

  const acrossListings = [
    { quantity: 1, locked: true },
    { quantity: 1, locked: true, listingId: "lst_second" },
  ];
  it.each<[string, number, readonly Hold[], readonly Line[], readonly string[], number]>([
    ["an optimized line for two and one copy", 1, [], [{ quantity: 2 }], [], 0],
    ["an optimized line for two and one copy left by another checkout", 2, [other], [{ quantity: 2 }], [], 0],
    ["an optimized line for two and two copies", 2, [], [{ quantity: 2 }], ["cli_0"], 2],
    ["a line locked to each listing and one copy", 1, [], acrossListings, ["cli_0"], 1],
    ["a line locked to each listing and two copies", 2, [], acrossListings, ["cli_0", "cli_1"], 2],
  ])("sells an item's stock once across its listings: %s", async (_name, total, holds, lines, ready, quantity) => {
    await stock(total, { listings: ["lst_card", "lst_second"] });
    await projected(...holds);
    const orders = runtime(ownedBy());
    expect((await orders.previewCheckoutFulfillment(checkout(lines))).readyLineKeys).toEqual(ready);
    const confirmed = orders.createOrdersFromCheckout(checkout(lines), context);
    if (quantity === 0) await expect(confirmed).rejects.toThrow(nothingFulfillable);
    else await confirmed;
    expect(await reservationRequests()).toEqual(quantity === 0 ? [] : [[{ quantity, holdId: null }]]);
  });

  it("previews lines as unavailable, not as an error, when its holds no longer fit them", async () => {
    await stock(3);
    const three = { holdId: "hld_three", quantity: 3 };
    await projected(three);
    const preview = await runtime(ownedBy(three)).previewCheckoutFulfillment(
      checkout([{ quantity: 1 }, { quantity: 1 }]),
    );
    expect(preview.unavailableLineKeys).toEqual(["cli_0", "cli_1"]);
    expect(preview.readyLineKeys).toEqual([]);
  });

  it("still applies the listing's quantity cap and purchase limits to stock it holds", async () => {
    await stock(5, { cap: 1 });
    const two = { holdId: "hld_two", quantity: 2 };
    await projected(two);
    const orders = runtime(ownedBy(two));
    const reasons = async () =>
      (await orders.previewCheckoutFulfillment(checkout([{ quantity: 2, locked: true }]))).unavailableLines.map(
        (line) => line.reason,
      );
    expect(await reasons()).toEqual(["Locked listing has insufficient quantity."]);
    await pools.ordering.query(
      "UPDATE ordering_market_listing_inputs SET quantity_cap = 5, max_units_per_customer_account = 1",
    );
    expect(await reasons()).toEqual(["Listing purchase limit reached for this customer account."]);
  });

  const holdOf = (quantity: number) => ({ holdId: "hld_own", quantity });
  /** What this buyer's purchase limits have counted so far. */
  async function claimed() {
    const claims = await pools.ordering.query<{ listing_id: string; quantity: number; status: string }>(
      "SELECT listing_id, quantity, status FROM ordering_listing_purchase_limit_claims ORDER BY listing_id",
    );
    return claims.rows;
  }
  const limit = (
    column: "max_units_per_order" | "max_units_per_day" | "max_units_per_customer_account",
    units: number,
  ) => pools.ordering.query(`UPDATE ordering_market_listing_inputs SET ${column} = $1`, [units]);

  for (const sourceType of ["cart-checkout", "buy-now"] as const) {
    for (const locked of [true, false]) {
      it.each([
        [2, 3],
        [3, 5],
        [1, 3],
      ])(
        `orders %i of %i copies it holds (${sourceType}, ${locked ? "locked" : "optimized"} line)`,
        async (quantity, total) => {
          await stock(total);
          await projected(holdOf(quantity));
          const orders = runtime(ownedBy(holdOf(quantity)));
          const params = checkout([{ quantity, locked }], { sourceType });

          const { revision, readyLineKeys } = await orders.previewCheckoutFulfillment(params);
          expect(readyLineKeys).toEqual(["cli_0"]);
          await orders.createOrdersFromCheckout({ ...params, fulfillmentPreviewRevision: revision }, context);
          expect(await reservationRequests()).toEqual([[{ quantity, holdId: "hld_own" }]]);
          expect(await claimed()).toEqual([]);
        },
      );
    }
  }

  it("orders the copies it holds beside another checkout's hold on the rest", async () => {
    await stock(3);
    await projected(holdOf(2), other);
    await runtime(ownedBy(holdOf(2))).createOrdersFromCheckout(checkout([{ quantity: 2 }]), context);
    expect(await reservationRequests()).toEqual([[{ quantity: 2, holdId: "hld_own" }]]);
  });

  it("confirms again with more held than free after its first attempt was interrupted", async () => {
    await stock(3);
    await limit("max_units_per_day", 2);
    await projected(holdOf(2));
    await claimOrderSource(pools.ordering, {
      sourceType: "cart-checkout",
      sourceReferenceId: "chk_own",
      buyerAccountId: buyer,
      orderIds: ["ord_interrupted" as OrderId],
    });
    await pools.ordering.query("UPDATE ordering_order_source_claims SET updated_at = now() - interval '1 hour'");
    await runtime(ownedBy(holdOf(2))).createOrdersFromCheckout(checkout([{ quantity: 2 }]), context);
    expect(await reservationRequests()).toEqual([[{ quantity: 2, holdId: "hld_own" }]]);
    expect(await claimed()).toEqual([{ listing_id: "lst_card", quantity: 2, status: "claimed" }]);
  });

  for (const column of ["max_units_per_day", "max_units_per_customer_account"] as const) {
    it(`counts the last copies it holds towards ${column}`, async () => {
      await stock(2);
      await limit(column, 2);
      await projected(holdOf(2));
      const orders = runtime(ownedBy(holdOf(2)));
      await orders.createOrdersFromCheckout(checkout([{ quantity: 2 }]), context);
      expect(await claimed()).toEqual([{ listing_id: "lst_card", quantity: 2, status: "claimed" }]);

      await pools.ordering.query("UPDATE ordering_inventory_item_inputs SET total_quantity = 5");
      const next = checkout([{ quantity: 1, locked: true }], { checkoutSessionId: "chk_next" });
      expect((await orders.previewCheckoutFulfillment(next)).unavailableLines.map((line) => line.reason)).toEqual([
        "Listing purchase limit reached for this customer account.",
      ]);
      await expect(orders.createOrdersFromCheckout(next, context)).rejects.toThrow(nothingFulfillable);
      expect(await reservationRequests()).toHaveLength(1);
    });

    it(`asks a guest who holds the last copy to sign in for ${column}`, async () => {
      await stock(1);
      await limit(column, 2);
      await projected(own);
      await expect(
        runtime(ownedBy(own)).createOrdersFromCheckout({ ...checkout(), customerAccountIsGuest: true }, context),
      ).rejects.toMatchObject({ name: "OrderingDomainError", code: "account_sign_in_required" });
      expect(await reservationRequests()).toEqual([]);
      expect(await claimed()).toEqual([]);
    });
  }

  it.each(["max_units_per_order", "max_units_per_day", "max_units_per_customer_account"] as const)(
    "buys no more than %s allows, whatever it holds",
    async (column) => {
      await stock(3);
      await limit(column, 1);
      await projected(holdOf(2));
      const orders = runtime(ownedBy(holdOf(2)));
      const params = checkout([{ quantity: 2, locked: true }]);
      expect((await orders.previewCheckoutFulfillment(params)).unavailableLines.map((line) => line.reason)).toEqual([
        "Listing purchase limit reached for this customer account.",
      ]);
      await expect(orders.createOrdersFromCheckout(params, context)).rejects.toThrow(nothingFulfillable);
      expect(await claimed()).toEqual([]);
    },
  );

  it("never adds another checkout's hold to what a plan may buy", async () => {
    await stock(3);
    await projected({ ...other, quantity: 2 });
    const plan = {
      orderDrafts: [
        {
          sourceType: "cart-checkout" as const,
          sourceReferenceId: "chk_own",
          lines: [{ listingId: "lst_card", quantity: 2 }],
        },
      ],
    };
    const check = (ownHoldIds: readonly string[]) =>
      assertPlanPurchaseLimits(pools.ordering, buyer, plan, "cart-checkout", "chk_own", ownHoldIds);
    await expect(check([])).rejects.toThrow("Listing purchase limit reached");
    await expect(check(["hld_own"])).rejects.toThrow("Listing purchase limit reached");
  });
  it("gives the buyer's limit back for a seller whose orders no longer fit, and only for that seller", async () => {
    await stock(5, { listings: ["lst_card", "lst_second", "lst_other"] });
    await limit("max_units_per_day", 5);
    await pools.ordering.query(
      "INSERT INTO ordering_account_pages (account_id, display_name, status) VALUES ('acc_other', 'Other', 'active')",
    );
    await pools.ordering.query(
      "UPDATE ordering_market_listing_inputs SET seller_account_id = 'acc_other' WHERE listing_id = 'lst_other'",
    );
    // Two ship-from addresses make two orders, and this seller has room for one.
    await pools.ordering.query(
      "UPDATE ordering_market_listing_inputs SET ship_from_address = $1::jsonb WHERE listing_id = 'lst_second'",
      [JSON.stringify({ ...shipFromAddress, line1: "9 Second Street" })],
    );
    await pools.ordering.query(
      "INSERT INTO ordering_seller_order_capacity_inputs (seller_account_id, max_open_orders) VALUES ($1, 1)",
      [seller],
    );
    const orders = runtime();
    const lines = ["lst_card", "lst_second", "lst_other"].map((listingId) => ({
      quantity: 1,
      locked: true,
      listingId,
    }));

    const result = await orders.createOrdersFromCheckout(checkout(lines), context);
    expect(result.orderIds).toHaveLength(1);
    expect(result.rejectedSellerAccountIds).toEqual([seller]);
    expect(result.orderedLines).toEqual([{ lineKey: "cli_2", quantity: 1 }]);
    expect(await claimed()).toEqual([
      { listing_id: "lst_card", quantity: 1, status: "released" },
      { listing_id: "lst_other", quantity: 1, status: "claimed" },
      { listing_id: "lst_second", quantity: 1, status: "released" },
    ]);
    const usage = await pools.ordering.query(
      `SELECT listing_id, day_quantity, customer_account_quantity
       FROM ordering_listing_purchase_limit_usage ORDER BY listing_id`,
    );
    expect(usage.rows).toEqual([
      { listing_id: "lst_card", day_quantity: 0, customer_account_quantity: 0 },
      { listing_id: "lst_other", day_quantity: 1, customer_account_quantity: 1 },
      { listing_id: "lst_second", day_quantity: 0, customer_account_quantity: 0 },
    ]);

    // Confirming again answers the same order and gives nothing back twice.
    expect(await orders.createOrdersFromCheckout(checkout(lines), context)).toMatchObject({
      orderIds: result.orderIds,
      orderedLines: [{ lineKey: "cli_2", quantity: 1 }],
    });
    const next = checkout([{ quantity: 5, locked: true }], { checkoutSessionId: "chk_next" });
    expect((await orders.createOrdersFromCheckout(next, context)).orderIds).toHaveLength(1);
  });
  it("counts the copies it ordered of a line split over sellers when one has no room for its orders", async () => {
    await stock(3, { listings: ["lst_card", "lst_second", "lst_other"], cap: 1 });
    await pools.ordering.query(
      "INSERT INTO ordering_account_pages (account_id, display_name, status) VALUES ('acc_other', 'Other', 'active')",
    );
    await pools.ordering.query(
      "UPDATE ordering_market_listing_inputs SET seller_account_id = 'acc_other' WHERE listing_id = 'lst_other'",
    );
    await pools.ordering.query(
      "UPDATE ordering_market_listing_inputs SET ship_from_address = $1::jsonb WHERE listing_id = 'lst_second'",
      [JSON.stringify({ ...shipFromAddress, line1: "9 Second Street" })],
    );
    await pools.ordering.query(
      "INSERT INTO ordering_seller_order_capacity_inputs (seller_account_id, max_open_orders) VALUES ($1, 1)",
      [seller],
    );
    const asked = checkout([{ quantity: 3 }]);
    const orders = runtime();
    expect((await orders.previewCheckoutFulfillment(asked)).readyLineKeys).toEqual(["cli_0"]);
    const result = await orders.createOrdersFromCheckout(asked, context);
    expect(result).toMatchObject({
      rejectedSellerAccountIds: [seller],
      orderedLines: [{ lineKey: "cli_0", quantity: 1 }],
    });
    expect((await reservationRequests()).flat().map(({ quantity }) => quantity)).toEqual([1]);
  });
  it("names only the lines it ordered when a buyer accepts that the others can't be had", async () => {
    await stock(5, { listings: ["lst_card", "lst_second"] });
    await pools.ordering.query(
      "UPDATE ordering_market_listing_inputs SET ship_from_address = '{}' WHERE listing_id = 'lst_second'",
    );
    const asked = checkout([
      { quantity: 1, locked: true, listingId: "lst_second" },
      { quantity: 1, locked: true },
    ]);
    const orders = runtime();
    const result = await orders.createOrdersFromCheckout(
      { ...asked, fulfillmentPreviewRevision: "rev_earlier", acknowledgedMaterialChanges: true },
      context,
    );
    expect(result).toMatchObject({ orderedLines: [{ lineKey: "cli_1", quantity: 1 }] });
    expect(result.orderIds).toHaveLength(1);
  });
  it("orders an accepted offer without giving it a checkout's hold", async () => {
    await stock(1);
    await projected(own);
    const checkoutHoldReader = vi.fn(ownedBy(own));
    await expect(
      runtime(checkoutHoldReader).createOrdersFromAcceptedOffer(
        {
          offerId: "chk_own",
          buyerAccountId: buyer,
          sellerAccountId: seller,
          listingId: "lst_card",
          inventoryItemId: "inv_card",
          listingVersion: 1,
          catalogItemId: "cat_card",
          productId: "cat_card::",
          itemTitle: "Card",
          itemSubtitle: null,
          selectedOptions: [],
          productSummary: null,
          priceAmount: "150.00",
          marketplaceSalesFeePercentageBps: 0,
          marketplaceSalesFeeFixedAmount: "1.00",
          marketplaceSalesFeeCapAmount: null,
          marketplaceSalesFeeUnitAmount: "1.00",
          sellerNetUnitAmount: "149.00",
          termsScheduleId: null,
          termsAgreementId: null,
          termsResolvedAt: "2026-09-01T00:00:00.000Z",
          feeQuoteFingerprint: "sha256:own-hold",
          listingEvidencePolicyId: null,
          listingEvidencePolicyVersion: null,
          listingEvidencePolicyHash: "sha256:own-hold",
          listingEvidenceSnapshot: {
            schemaVersion: 1,
            policyHash: "sha256:own-hold",
            snapshotHash: "sha256:own-hold",
            createdAt: "2026-09-01T00:00:00.000Z",
            evidence: [],
          },
          shippingDestinationSnapshot: shippingAddress,
          quantityRequested: 1,
        },
        context,
      ),
    ).resolves.toMatchObject({ orderIds: [expect.any(String)] });
    expect(checkoutHoldReader).not.toHaveBeenCalled();
    // The offer asks Inventory for a unit of its own. The checkout's hold stays the checkout's.
    expect(await reservationRequests()).toEqual([[{ quantity: 1, holdId: null }]]);
  });
});
