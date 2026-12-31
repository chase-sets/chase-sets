import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createProjectionAwarePool, runInProjectionDbContext } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import {
  createPostgresEventStore,
  eventCorePostgresSchemaSql,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { module as orderingModule } from "../../../index";
import { buildOrderingListingQuantityReactionHandlers } from "../integrations/supply/listing-quantity-reaction";
import { createOfferOrderAdmission } from "./offer-order-admission";
import {
  context,
  createCheckpointStore,
  createOrderingOrderRuntimeForTest,
  productMeasureForCandidate,
  shipFromAddress,
  shippingAddress,
} from "./runtime-test-harness";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
const describeDb = databaseUrl ? describe : describe.skip;
const seller = "acc_seller" as AccountId;
const soldOut = "Not enough active supply is available for Card.";
const admitted = { status: "admitted" } as const;
const after = "2999-01-01T00:00:00.000Z";
const before = "2020-01-01T00:00:00.000Z";

describeDb("the units a Listing has left while its sales are in progress", () => {
  let pools: Readonly<Record<"ordering", PgTransactionalPool>>;
  let db: PgTransactionalPool;
  let versions: Map<string, number>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseUrl!, ["ordering"], "ordering_listing_quantity");
    await ensureMultiContextTestDatabases(databaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
    db = pools.ordering;
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await db.query(orderingModule.schemaSql);
    await db.query(eventCorePostgresSchemaSql);
    versions = new Map();
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  /** One Marketplace fact about a Listing, or one of Ordering's about an Order, as the reaction gets it. */
  async function apply(
    type: string,
    listingId: string,
    data: Readonly<Record<string, unknown>>,
    { version, recordedAt = after }: Readonly<{ version?: number; recordedAt?: string }> = {},
  ) {
    const streamVersion = version ?? (versions.get(listingId) ?? 0) + 1;
    versions.set(listingId, Math.max(streamVersion, versions.get(listingId) ?? 0));
    const event = buildTransportEvent(type, data, { streamId: `marketplace.listing-${listingId}` });
    await buildOrderingListingQuantityReactionHandlers(db)[type]!({
      ...event,
      streamVersion,
      timing: { ...event.timing, recordedAt },
    } as never);
  }

  /** A Listing with plenty of stock behind it that offers `quantity` units. */
  async function listing(
    listingId: string,
    quantity: number,
    options: Readonly<{ followsStock?: true; sellerAccountId?: string; recordedAt?: string }> = {},
  ) {
    const sellerAccountId = options.sellerAccountId ?? seller;
    const card = { catalogItemId: `cat_${listingId}`, productId: `cat_${listingId}::` };
    await db.query(
      `INSERT INTO ordering_account_pages (account_id, display_name, status)
       VALUES ($1, 'Seller', 'active') ON CONFLICT (account_id) DO NOTHING`,
      [sellerAccountId],
    );
    await db.query(
      `INSERT INTO ordering_inventory_item_inputs
         (item_id, seller_account_id, catalog_catalog_item_id, product_id, total_quantity, updated_at, last_stream_version)
       VALUES ($1, $2, $3, $4, 100, now(), 1)`,
      [`inv_${listingId}`, sellerAccountId, card.catalogItemId, card.productId],
    );
    await db.query(
      `INSERT INTO ordering_market_listing_inputs
         (listing_id, seller_account_id, inventory_item_id, catalog_catalog_item_id, product_id, item_title,
          ship_from_code, ship_from_address, product_measure_snapshot, price_amount, price_currency_code,
          listing_stream_version, marketplace_sales_fee_unit_amount, seller_net_unit_amount, terms_resolved_at,
          quantity_cap, status, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'Card', 'CHI', $6::jsonb, $7::jsonb, 150, 'USD', 1, 1, 149, now(), $8, 'active', now())`,
      [
        listingId,
        sellerAccountId,
        `inv_${listingId}`,
        card.catalogItemId,
        card.productId,
        JSON.stringify(shipFromAddress),
        JSON.stringify(productMeasureForCandidate(card as never)),
        quantity,
      ],
    );
    await apply(
      "marketplace.listing.created",
      listingId,
      { quantityCap: quantity, ...(options.followsStock ? { followsStock: true } : {}) },
      options.recordedAt ? { recordedAt: options.recordedAt } : {},
    );
  }

  const runtime = (pool: PgTransactionalPool = db) =>
    createOrderingOrderRuntimeForTest({
      db: pool,
      eventStore: createPostgresEventStore({ pool }),
      checkpointStore: createCheckpointStore(),
      shippingQuotePolicy: {
        quote: () => ({ shippingOption: "standard", baseAmount: "4.99", discountAmount: "0.00", chargeAmount: "4.99" }),
      },
    });

  const buy = (
    checkoutSessionId: string,
    listingIds: readonly string[],
    quantity = 1,
    orders = runtime(),
    extra: Pick<
      Parameters<ReturnType<typeof runtime>["createOrdersFromCheckout"]>[0],
      "evidenceWindowSource" | "evidenceWindowSourceAdmissionConfigured"
    > = {},
  ) =>
    orders.createOrdersFromCheckout(
      {
        ...extra,
        buyerAccountId: context.audit.forAccountId,
        checkoutSessionId,
        sourceType: "cart-checkout" as const,
        shippingOption: "standard" as const,
        shippingAddress,
        lines: listingIds.map((listingId) => ({
          listingId,
          lockedListingId: listingId,
          fulfillmentMode: "locked-listing" as const,
          cartLineId: `cli_${listingId}`,
          catalogItemId: `cat_${listingId}`,
          productId: `cat_${listingId}::`,
          itemTitle: "Card",
          itemSubtitle: null,
          selectedOptions: [],
          productSummary: null,
          quantity,
        })),
      },
      context,
    );

  const accepted = (offerId: string, listingId: string, quantityRequested = 1) => ({
    offerId,
    buyerAccountId: context.audit.forAccountId,
    sellerAccountId: seller,
    listingId,
    inventoryItemId: `inv_${listingId}`,
    listingVersion: 1,
    catalogItemId: `cat_${listingId}`,
    productId: `cat_${listingId}::`,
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
    feeQuoteFingerprint: "sha256:quote",
    listingEvidencePolicyId: null,
    listingEvidencePolicyVersion: null,
    listingEvidencePolicyHash: "sha256:policy",
    listingEvidenceSnapshot: {
      schemaVersion: 1 as const,
      policyHash: "sha256:policy",
      snapshotHash: "sha256:snapshot",
      createdAt: "2026-09-01T00:00:00.000Z",
      evidence: [],
    },
    shippingDestinationSnapshot: shippingAddress,
    quantityRequested,
  });

  const offer = (offerId: string, listingId: string, quantity = 1, batchId?: string) => ({
    offerId,
    sourceId: batchId ?? offerId,
    sourceType: batchId ? ("batch" as const) : ("offer" as const),
    buyerAccountId: "acc_buyer",
    listingId,
    quantity,
    shippingDestinationSnapshot: shippingAddress,
  });
  const admit = (attemptId: string, ...offers: ReturnType<typeof offer>[]) =>
    createOfferOrderAdmission(db).admit({ attemptId, sellerAccountId: seller, offers });
  const cancelAttempt = (attemptId: string) => createOfferOrderAdmission(db).cancel({ attemptId });

  async function claims(pool: PgQueryable = db) {
    const { rows } = await pool.query<{ claim_id: string; listing_id: string; units: number }>(
      `SELECT claim_id, listing_id, units FROM ordering_listing_quantity_claims
       WHERE expires_at > now() ORDER BY claim_id, listing_id`,
    );
    return rows.map((row) => `${row.claim_id}:${row.listing_id}:${row.units}`);
  }
  const expire = () => db.query("UPDATE ordering_listing_quantity_claims SET expires_at = now() - interval '1 second'");
  const orderCount = async () =>
    (await db.query("SELECT 1 FROM event_store_events WHERE event_type = 'ordering.order.created'")).rows.length;

  it("sells a typed quantity of one to one of two buyers at once, whatever the stock", async () => {
    for (let round = 0; round < 5; round++) {
      const listingId = `lst_${round}`;
      await listing(listingId, 1);
      const results = await Promise.allSettled([
        buy(`chk_a_${round}`, [listingId]),
        buy(`chk_b_${round}`, [listingId]),
      ]);
      const sold = results.filter((result) => result.status === "fulfilled");
      expect(sold).toHaveLength(1);
      expect(results.filter((result) => result.status === "rejected")).toEqual([
        { status: "rejected", reason: expect.objectContaining({ message: soldOut }) },
      ]);
      expect(await claims()).toContain(`${sold[0]!.value.orderIds[0]}:${listingId}:1`);
    }
    expect(await orderCount()).toBe(5);
    expect(await claims()).toHaveLength(5);
    expect((await db.query("SELECT 1 FROM ordering_order_source_claims WHERE status <> 'created'")).rows).toEqual([]);
  });

  it("sells the last unit to a buyer or by an accepted Offer, never both", async () => {
    for (let round = 0; round < 5; round++) {
      const listingId = `lst_${round}`;
      await listing(listingId, 1);
      const [checkout, admission] = await Promise.all([
        buy(`chk_${round}`, [listingId]).then(
          () => true,
          () => false,
        ),
        admit(`attempt_${round}`, offer(`off_${round}`, listingId)),
      ]);
      expect([checkout, admission.status === "admitted"].filter(Boolean)).toHaveLength(1);
    }
  });

  it("takes carts with the same Listings in another order one after the other", async () => {
    await listing("lst_a", 4);
    await listing("lst_b", 4);
    const orders = await Promise.all(
      [0, 1, 2, 3].map((index) => buy(`chk_${index}`, index % 2 ? ["lst_b", "lst_a"] : ["lst_a", "lst_b"])),
    );
    expect(orders).toHaveLength(4);
    await expect(buy("chk_late", ["lst_a"])).rejects.toThrow(soldOut);
  });

  it("refuses the whole checkout and claims nothing for the other seller", async () => {
    await listing("lst_a", 1);
    await listing("lst_b", 5, { sellerAccountId: "acc_other_seller" });
    await buy("chk_first", ["lst_a"]);
    const claimed = await claims();
    await expect(buy("chk_both", ["lst_b", "lst_a"])).rejects.toThrow(soldOut);
    expect(await claims()).toEqual(claimed);
    expect(await orderCount()).toBe(1);
  });

  it.each([
    ["checkout", {}],
    [
      "checkout inside an evidence window",
      {
        evidenceWindowSourceAdmissionConfigured: true,
        evidenceWindowSource: {
          windowId: "abcdef0123456789abcdef0123456789",
          subInvocation: "2a" as const,
          windowOpenedAt: new Date().toISOString(),
        },
      },
    ],
  ])("gives back a seller's units when their open order limit leaves them out of a %s", async (_kind, extra) => {
    await listing("lst_full", 1, { sellerAccountId: "acc_full" });
    await listing("lst_other", 1);
    await db.query(
      "INSERT INTO ordering_seller_order_capacity_inputs (seller_account_id, max_open_orders) VALUES ('acc_full', 1)",
    );
    // The place is taken between the plan and the claim, which the supply read can't see.
    const stopsAt = (sql: string) => sql.includes("INSERT INTO ordering_seller_order_capacity_inputs");
    const racing: PgTransactionalPool = {
      ...db,
      query: (sql: string, values?: readonly unknown[]) => db.query(sql, values as never),
      connect: async () => {
        const client = await db.connect();
        return {
          query: async (sql: string, values?: readonly unknown[]) => {
            if (stopsAt(sql) && values?.[0] === "acc_full") {
              await db.query(
                `INSERT INTO ordering_seller_open_order_claims (order_id, seller_account_id)
                 VALUES ('ord_race', 'acc_full') ON CONFLICT DO NOTHING`,
              );
            }
            return client.query(sql, values as never);
          },
          release: (error?: unknown) => client.release(error as never),
        };
      },
    } as never;
    const result = await buy("chk_both", ["lst_full", "lst_other"], 1, runtime(racing), extra);
    expect(result.rejectedSellerAccountIds).toEqual(["acc_full"]);
    expect(await claims()).toEqual([`${result.orderIds[0]}:lst_other:1`]);
  });

  it("ends an Order's claim together with the quantity Marketplace counted it in", async () => {
    await listing("lst_a", 2);
    const { orderIds } = await buy("chk_first", ["lst_a"]);
    await expect(buy("chk_two", ["lst_a"], 2)).rejects.toThrow(soldOut);
    const sold = { orderId: orderIds[0], change: "sold", units: 1 };
    await apply("marketplace.listing.quantity-cap-updated", "lst_a", { quantityCap: 1, quantityUse: sold });
    expect(await claims()).toEqual([]);
    await expect(buy("chk_two", ["lst_a"], 2)).rejects.toThrow(soldOut);
    const last = await buy("chk_last", ["lst_a"]);
    await apply("marketplace.listing.paused", "lst_a", {
      reason: "quantity-sold",
      quantityUse: { orderId: last.orderIds[0], change: "sold", units: 1 },
    });
    expect(await claims()).toEqual([]);
    await expect(buy("chk_none", ["lst_a"])).rejects.toThrow(soldOut);
    await apply("marketplace.listing.quantity-cap-updated", "lst_a", {
      quantityCap: 1,
      quantityUse: { orderId: orderIds[0], change: "returned", units: 1 },
    });
    await buy("chk_returned", ["lst_a"]);
  });

  it("keeps the quantity through a seller's pause, an older event and a repeated one", async () => {
    await listing("lst_a", 3);
    await apply("marketplace.listing.paused", "lst_a", { reason: "seller" });
    await apply("marketplace.listing.quantity-cap-updated", "lst_a", { quantityCap: 2 }, { version: 3 });
    await apply("marketplace.listing.created", "lst_a", { quantityCap: 3 }, { version: 1 });
    expect(
      (await db.query("SELECT quantity::integer, stream_version::integer FROM ordering_listing_quantities")).rows,
    ).toEqual([{ quantity: 2, stream_version: 3 }]);
  });

  it("frees an Order's units when it is cancelled, before or after Marketplace counted it", async () => {
    await listing("lst_a", 1);
    const { orderIds } = await buy("chk_first", ["lst_a"]);
    const cancelled = { orderId: orderIds[0] };
    await apply("ordering.order.cancelled", "unused", cancelled);
    await apply("ordering.order.cancelled", "unused", cancelled);
    await buy("chk_second", ["lst_a"]);
  });

  it("frees the units of a checkout that stopped before its Order existed, by time alone or by its retry", async () => {
    await listing("lst_a", 1);
    const stopping: PgTransactionalPool = {
      query: (sql: string, values?: readonly unknown[]) => db.query(sql, values as never),
      connect: async () => {
        const client = await db.connect();
        return {
          query: async (sql: string, values?: readonly unknown[]) => {
            if (
              sql.includes("INSERT INTO event_store_streams") ||
              sql.includes("DELETE FROM ordering_listing_quantity_")
            )
              throw new Error("process stopped");
            return client.query(sql, values as never);
          },
          release: (error?: unknown) => client.release(error as never),
        };
      },
    } as never;
    await expect(buy("chk_stopped", ["lst_a"], 1, runtime(stopping))).rejects.toThrow("Failed to append events");
    expect(await claims()).toHaveLength(1);
    await expect(buy("chk_other", ["lst_a"])).rejects.toThrow(soldOut);

    // The buyer comes back: their interrupted attempt is undone first.
    await db.query("UPDATE ordering_order_source_claims SET updated_at = now() - interval '1 hour'");
    const { orderIds } = await buy("chk_stopped", ["lst_a"]);
    expect(await claims()).toEqual([`${orderIds[0]}:lst_a:1`]);

    // Nobody comes back: the claim runs out.
    await expire();
    await buy("chk_other", ["lst_a"]);
  });

  it("admits an Offer once per Offer, tells the next what is left, and moves the units to its Order", async () => {
    await listing("lst_a", 3);
    expect(await admit("one", offer("off_one", "lst_a", 2))).toEqual(admitted);
    expect(await admit("again", offer("off_one", "lst_a", 2))).toEqual(admitted);
    expect(await admit("two", offer("off_two", "lst_a", 2))).toEqual({
      status: "refused",
      code: "listing_quantity_reached",
      listingId: "lst_a",
      needed: 2,
      left: 1,
    });
    await cancelAttempt("again");
    await expect(buy("chk_two", ["lst_a"], 2)).rejects.toThrow(soldOut);
    const { orderIds } = await runtime().createOrdersFromAcceptedOffer(accepted("off_one", "lst_a", 2), context);
    expect(await claims()).toEqual([`${orderIds[0]}:lst_a:2`]);
    await expect(buy("chk_two", ["lst_a"], 2)).rejects.toThrow(soldOut);
    await buy("chk_one", ["lst_a"]);
  });

  it("frees the units of an acceptance that did not commit", async () => {
    await listing("lst_a", 1);
    expect(await admit("one", offer("off_one", "lst_a"))).toEqual(admitted);
    await cancelAttempt("one");
    expect(await admit("two", offer("off_two", "lst_a"))).toEqual(admitted);
    await expire();
    expect(await admit("three", offer("off_three", "lst_a"))).toEqual(admitted);
  });

  // The Offer's units were free again after 15 minutes, and Marketplace has counted another buyer's Order for them.
  it.each(["single", "batch"] as const)(
    "orders a %s acceptance although another buyer got the Listing's last typed unit",
    async (kind) => {
      await listing("lst_a", 1);
      await listing("lst_b", 5);
      const batchId = kind === "batch" ? "batch" : undefined;
      await admit("one", offer("off_one", "lst_a", 1, batchId));
      if (batchId) await admit("two", offer("off_two", "lst_b", 1, batchId));
      await expire();
      const bought = await buy("chk_first", ["lst_a"]);
      await apply("marketplace.listing.paused", "lst_a", {
        reason: "quantity-sold",
        quantityUse: { orderId: bought.orderIds[0], change: "sold", units: 1 },
      });
      await db.query(
        "UPDATE ordering_market_listing_inputs SET quantity_cap = 0, status = 'paused' WHERE listing_id = 'lst_a'",
      );

      const { orderIds } = batchId
        ? await runtime().createOrdersFromAcceptedOfferBatch(
            {
              acceptanceBatchId: batchId,
              offers: [accepted("off_one", "lst_a"), accepted("off_two", "lst_b")],
            },
            context,
          )
        : await runtime().createOrdersFromAcceptedOffer(accepted("off_one", "lst_a"), context);
      expect(orderIds).toHaveLength(1);
      expect(await orderCount()).toBe(2);
      expect(await claims()).toEqual([`${orderIds[0]}:lst_a:1`, ...(batchId ? [`${orderIds[0]}:lst_b:1`] : [])].sort());
      await expect(buy("chk_none", ["lst_a"])).rejects.toThrow("No checkout lines are currently fulfillable.");
    },
  );

  // Two buyers in one acceptance get an Order each, one after the other.
  describe("a batch whose Orders share a Listing", () => {
    const batchOf = (orders: ReturnType<typeof runtime>, ...offers: Parameters<typeof accepted>[]) =>
      orders.createOrdersFromAcceptedOfferBatch(
        {
          acceptanceBatchId: "batch",
          offers: offers.map((entry) => ({
            ...accepted(...entry),
            buyerAccountId: `acc_buyer_${entry[0]}` as AccountId,
          })),
        },
        context,
      );
    beforeEach(async () => {
      await listing("lst_a", 3);
      const sale = [offer("off_one", "lst_a", 2, "batch"), offer("off_two", "lst_a", 1, "batch")];
      expect(await admit("one", ...sale)).toEqual(admitted);
    });

    it("keeps the units of every Order until Marketplace counted it", async () => {
      const { orderIds } = await batchOf(runtime(), ["off_one", "lst_a", 2], ["off_two", "lst_a", 1]);
      expect(orderIds).toHaveLength(2);
      expect(await claims()).toEqual([`${orderIds[0]}:lst_a:2`, `${orderIds[1]}:lst_a:1`].sort());
      await expect(buy("chk_beside", ["lst_a"])).rejects.toThrow(soldOut);
    });

    it("keeps an Offer's units until its own Order, and the first Order's when the second is created later", async () => {
      const first = await batchOf(runtime(), ["off_one", "lst_a", 2]);
      expect(await claims()).toEqual(["off_two:lst_a:1", `${first.orderIds[0]}:lst_a:2`].sort());
      const second = await batchOf(runtime(), ["off_two", "lst_a", 1]);
      expect(await claims()).toEqual([`${first.orderIds[0]}:lst_a:2`, `${second.orderIds[0]}:lst_a:1`].sort());
      await expect(buy("chk_beside", ["lst_a"])).rejects.toThrow(soldOut);
    });

    it("claims the same units again when the acceptance is retried after its second Order failed", async () => {
      const sale: Parameters<typeof accepted>[] = [
        ["off_one", "lst_a", 2],
        ["off_two", "lst_a", 1],
      ];
      const orders = runtime(createProjectionAwarePool(db));
      /** One delivery of the acceptance, in the one transaction its reaction has. */
      async function deliver(failsAt: number) {
        const client = await db.connect();
        let created = 0;
        const failing = {
          query: (sql: string, values?: readonly unknown[]) => {
            if (sql.includes("INSERT INTO event_store_streams") && ++created === failsAt)
              throw new Error("process stopped");
            return client.query(sql, values as never);
          },
        } as PgQueryable;
        try {
          await client.query("BEGIN");
          const result = await runInProjectionDbContext(failing, () => batchOf(orders, ...sale));
          await client.query("COMMIT");
          return result.orderIds;
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
      }
      await expect(deliver(2)).rejects.toThrow();
      expect(await orderCount()).toBe(0);
      expect(await claims()).toEqual(["off_one:lst_a:2", "off_two:lst_a:1"]);
      const orderIds = await deliver(0);
      expect(await claims()).toEqual([`${orderIds[0]}:lst_a:2`, `${orderIds[1]}:lst_a:1`].sort());
    });

    it("ends the claim of an Offer that is ordered on its own after its batch", async () => {
      const { orderIds } = await batchOf(runtime(), ["off_one", "lst_a", 2]);
      const late = await runtime().createOrdersFromAcceptedOffer(accepted("off_two", "lst_a", 1), context);
      expect(await claims()).toEqual([`${orderIds[0]}:lst_a:2`, `${late.orderIds[0]}:lst_a:1`].sort());
    });
  });

  it("refuses a sale of several Offers whole, and never the rest of one that has begun", async () => {
    await listing("lst_a", 2);
    const sale = ["off_1", "off_2", "off_3"].map((offerId) => offer(offerId, "lst_a", 1, "batch"));
    expect(await admit("whole", ...sale)).toMatchObject({ status: "refused", needed: 3, left: 2 });
    expect(await claims()).toEqual([]);
    expect(await admit("first", sale[0]!)).toEqual(admitted);
    await buy("chk_beside", ["lst_a"]);
    expect(await admit("second", sale[1]!)).toEqual(admitted);
    await expire();
    await buy("chk_later", ["lst_a"], 2);
    expect(await admit("third", sale[2]!)).toEqual(admitted);
    expect(await admit("other", offer("off_other", "lst_a", 1, "other_batch"))).toMatchObject({ status: "refused" });
  });

  it("claims nothing when the seller's open order limit refuses the Offer", async () => {
    await listing("lst_a", 1);
    await db.query(
      "INSERT INTO ordering_seller_order_capacity_inputs (seller_account_id, max_open_orders) VALUES ($1, 1)",
      [seller],
    );
    await db.query(
      "INSERT INTO ordering_seller_open_order_claims (order_id, seller_account_id) VALUES ('ord_open', $1)",
      [seller],
    );
    expect(await admit("one", offer("off_one", "lst_a"))).toMatchObject({ code: "seller_order_capacity_reached" });
    expect(await claims()).toEqual([]);
  });

  it("leaves a Listing that follows its stock to Inventory, until the seller types a quantity", async () => {
    await listing("lst_a", 1, { followsStock: true });
    await buy("chk_one", ["lst_a"]);
    await buy("chk_two", ["lst_a"]);
    await apply("marketplace.listing.quantity-cap-updated", "lst_a", { quantityCap: 1 });
    await buy("chk_three", ["lst_a"]);
    await expire();
    await apply("marketplace.listing.quantity-cap-updated", "lst_a", { quantityCap: 1, followsStock: false });
    await buy("chk_four", ["lst_a"]);
    await expect(buy("chk_five", ["lst_a"])).rejects.toThrow(soldOut);
  });

  it("refuses nothing while old Listings are still being read in, or for one not read in yet", async () => {
    await listing("lst_a", 1, { recordedAt: before });
    await buy("chk_one", ["lst_a"]);
    await buy("chk_two", ["lst_a"]);
    await apply("marketplace.listing.paused", "lst_b", { reason: "seller" });
    await expect(buy("chk_three", ["lst_a"])).rejects.toThrow(soldOut);
    await db.query("DELETE FROM ordering_listing_quantities");
    await buy("chk_three", ["lst_a"]);
  });
});
