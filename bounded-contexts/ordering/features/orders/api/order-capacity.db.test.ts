import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createProjectionAwarePool, runInProjectionDbContext } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import {
  createPostgresEventStore,
  createPgPool,
  EVENT_STORE_MAX_PAYLOAD_BYTES,
  eventCorePostgresSchemaSql,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import type { EventStore } from "@chase-sets/event-core/event-store";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import type { OrderId, AccountId } from "@chase-sets/primitives/typed-ids";
import { Hono } from "hono";
import { module as orderingModule } from "../../../index";
import type { OrderingApiEnv } from "../../../api";
import { buildOrderingOrderProjectionHandlers } from "../read-model/projection";
import { buildOrderingFulfillmentCancellationProjectionHandlers } from "../integrations/fulfillment/fulfillment-projection";
import { createAccountSaleOrderRoutes } from "./route";
import { orderingOrderSchemaMigrations } from "../read-model/schema";
import { claimOrderSource, compensatePendingOrderSourceClaim, getOrderSourceClaim } from "./order-source-claims";
import {
  context,
  createCheckpointStore,
  createOrderingOrderRuntimeForTest,
  productMeasureForCandidate,
  shipFromAddress,
  shippingAddress,
  type SupplyCandidate,
} from "./runtime-test-harness";
import {
  backfillSellerOpenOrderClaims,
  claimSellerOrderCapacity,
  loadSellerOrderCapacityCap,
  reconcileSellerOrderCapacity,
  releaseSellerOrderCapacityClaim,
} from "./order-capacity";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["ordering"] as const;

async function setSellerCap(pool: PgTransactionalPool, sellerAccountId: string, maxOpenOrders: number | null) {
  await pool.query(
    `INSERT INTO ordering_seller_order_capacity_inputs (seller_account_id, max_open_orders, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (seller_account_id) DO UPDATE
     SET max_open_orders = EXCLUDED.max_open_orders, updated_at = EXCLUDED.updated_at`,
    [sellerAccountId, maxOpenOrders],
  );
}

async function openClaimCount(pool: PgTransactionalPool, sellerAccountId: string) {
  const result = await pool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM ordering_seller_open_order_claims WHERE seller_account_id = $1 AND status = 'claimed'`,
    [sellerAccountId],
  );
  return Number(result.rows[0]?.n ?? 0);
}

describeDb("ordering seller order capacity db", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;
  let databaseUrls: Readonly<Record<(typeof contextNames)[number], string>>;

  beforeAll(async () => {
    databaseUrls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, contextNames, "ordering_order_capacity");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.ordering.query(orderingModule.schemaSql);
    await pools.ordering.query(eventCorePostgresSchemaSql);
  });

  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  async function supply(listingId = "lst_a", sellerAccountId = `acc_${listingId}`) {
    const candidate: SupplyCandidate = {
      listingId,
      sellerAccountId,
      inventoryItemId: `inv_${listingId}`,
      catalogItemId: `cat_${listingId}`,
      productId: `cat_${listingId}::`,
      itemTitle: "Card",
      itemSubtitle: null,
      selectedOptions: [],
      productSummary: null,
      storageLocationName: null,
      shipFromCode: "CHI",
      priceAmount: "150.00",
      availableQuantity: 10,
      updatedAt: "2026-09-01T00:00:00.000Z",
    };
    await pools.ordering.query(
      `INSERT INTO ordering_account_pages (account_id, display_name, status)
       VALUES ($1, $1, 'active')
       ON CONFLICT (account_id) DO UPDATE SET status = 'active'`,
      [sellerAccountId],
    );
    await pools.ordering.query(
      `INSERT INTO ordering_inventory_item_inputs
       (item_id, seller_account_id, catalog_catalog_item_id, product_id, total_quantity, updated_at, last_stream_version)
       VALUES ($1, $2, $3, $4, 10, now(), 1)`,
      [candidate.inventoryItemId, candidate.sellerAccountId, candidate.catalogItemId, candidate.productId],
    );
    await pools.ordering.query(
      `INSERT INTO ordering_market_listing_inputs
       (listing_id, seller_account_id, inventory_item_id, catalog_catalog_item_id, product_id, item_title,
        ship_from_code, ship_from_address, product_measure_snapshot, price_amount, price_currency_code,
        listing_stream_version, marketplace_sales_fee_unit_amount, seller_net_unit_amount, terms_resolved_at,
        quantity_cap, max_units_per_day, max_units_per_customer_account, status, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'Card', 'CHI', $6::jsonb, $7::jsonb, 150, 'USD', 1, 1, 149, now(), 10, 2, 2, 'active', now())`,
      [
        listingId,
        candidate.sellerAccountId,
        candidate.inventoryItemId,
        candidate.catalogItemId,
        candidate.productId,
        JSON.stringify(shipFromAddress),
        JSON.stringify(productMeasureForCandidate(candidate)),
      ],
    );
    await setSellerCap(pools.ordering, candidate.sellerAccountId, 1);
  }

  function checkout(checkoutSessionId = "chk_failed", listingIds = ["lst_a"]) {
    return {
      buyerAccountId: context.audit.forAccountId,
      checkoutSessionId,
      sourceType: "cart-checkout" as const,
      shippingOption: "standard" as const,
      shippingAddress,
      lines: listingIds.map((listingId) => ({
        listingId,
        cartLineId: `cli_${listingId}`,
        catalogItemId: `cat_${listingId}`,
        productId: `cat_${listingId}::`,
        itemTitle: "Card",
        itemSubtitle: null,
        selectedOptions: [],
        productSummary: null,
        quantity: 1,
      })),
    };
  }

  function runtime(eventStore: EventStore = createPostgresEventStore({ pool: pools.ordering }), db = pools.ordering) {
    return createOrderingOrderRuntimeForTest({
      db,
      eventStore,
      checkpointStore: createCheckpointStore(),
      shippingQuotePolicy: {
        quote: () => ({ shippingOption: "standard", baseAmount: "4.99", discountAmount: "0.00", chargeAmount: "4.99" }),
      },
    });
  }

  // The public signal command opens a transaction. Bind it to the compensation
  // client as a savepoint, just as the internal checkout path reuses that client.
  function reconcileCompensatedSeller(seller: string, client: PgQueryable) {
    const db = createProjectionAwarePool(pools.ordering);
    const orders = runtime(createPostgresEventStore({ pool: db }), db);
    return runInProjectionDbContext(client, () => orders.reconcileSellerOrderCapacitySignal(seller, context));
  }

  async function snapshot() {
    const [capacity, purchase, usage, sources, orders] = await Promise.all([
      pools.ordering.query(
        "SELECT order_id, seller_account_id, status FROM ordering_seller_open_order_claims ORDER BY order_id",
      ),
      pools.ordering.query(
        "SELECT source_reference_id, buyer_account_id, status FROM ordering_listing_purchase_limit_claims ORDER BY source_reference_id, listing_id",
      ),
      pools.ordering.query(
        "SELECT buyer_account_id, day_quantity, customer_account_quantity FROM ordering_listing_purchase_limit_usage ORDER BY buyer_account_id, listing_id",
      ),
      pools.ordering.query(
        "SELECT source_reference_id, order_ids, status FROM ordering_order_source_claims ORDER BY source_reference_id",
      ),
      pools.ordering.query(
        "SELECT stream_id FROM event_store_streams WHERE stream_id LIKE 'ordering.order-%' ORDER BY stream_id",
      ),
    ]);
    return {
      capacity: capacity.rows,
      purchase: purchase.rows,
      usage: usage.rows,
      sources: sources.rows,
      orders: orders.rows,
    };
  }

  async function ageSourceClaims(db: PgQueryable = pools.ordering, age = "1 hour") {
    await db.query("UPDATE ordering_order_source_claims SET updated_at = clock_timestamp() - $1::interval", [age]);
  }

  // A process that stops loses its connections: its open transaction rolls back and it sends nothing more.
  function stoppingDb(stopsAt: (sql: string, values: readonly unknown[]) => boolean): PgTransactionalPool {
    let stopped = false;
    const wrap =
      (db: PgQueryable): PgQueryable["query"] =>
      async <Row = Record<string, unknown>>(sql: string, values: readonly unknown[] = []) => {
        stopped ||= stopsAt(sql, values);
        if (stopped) throw new Error("process stopped");
        return db.query<Row>(sql, values);
      };
    return {
      query: wrap(pools.ordering),
      connect: async () => {
        if (stopped) throw new Error("process stopped");
        const client = await pools.ordering.connect();
        return {
          query: wrap(client),
          release: (error?: unknown) => client.release(stopped ? new Error("process stopped") : error),
        };
      },
    };
  }

  function stopAtOrder(nth: number) {
    const streams = new Set<unknown>();
    return stoppingDb((sql, values) => {
      if (sql.includes("INSERT INTO event_store_streams") && String(values[0]).startsWith("ordering.order-")) {
        streams.add(values[0]);
      }
      return streams.size === nth;
    });
  }

  async function signalTypes(store: EventStore, seller = "acc_lst_a") {
    return (await store.readStream({ streamId: `ordering.seller-capacity-${seller}` })).map((event) => event.eventType);
  }

  function acceptedOffer(listingId: string, sellerAccountId = `acc_${listingId}`) {
    return {
      offerId: `off_${listingId}`,
      buyerAccountId: context.audit.forAccountId,
      sellerAccountId: sellerAccountId as AccountId,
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
      feeQuoteFingerprint: "sha256:9013-synthetic-control",
      listingEvidencePolicyId: null,
      listingEvidencePolicyVersion: null,
      listingEvidencePolicyHash: "sha256:9013-synthetic-control",
      listingEvidenceSnapshot: {
        schemaVersion: 1 as const,
        policyHash: "sha256:9013-synthetic-control",
        snapshotHash: "sha256:9013-synthetic-control",
        createdAt: "2026-09-01T00:00:00.000Z",
        evidence: [],
      },
      shippingDestinationSnapshot: shippingAddress,
      quantityRequested: 1,
    };
  }

  it("orders accepted Offers over the limit and keeps carts out until the seller is below it again", async () => {
    const seller = "acc_over_limit";
    for (const listingId of ["lst_one", "lst_two", "lst_cart"]) await supply(listingId, seller);
    const store = createPostgresEventStore({ pool: pools.ordering });
    const services = runtime(store);
    const orderIds = [];
    for (const listingId of ["lst_one", "lst_two"])
      orderIds.push(
        ...(await services.createOrdersFromAcceptedOffer(acceptedOffer(listingId, seller), context)).orderIds,
      );
    expect(orderIds).toHaveLength(2);
    expect(await services.getSellerOpenOrderCount(seller)).toBe(2);
    expect(await signalTypes(store, seller)).toEqual(["ordering.seller-capacity.reached"]);

    for (const [index, orderId] of orderIds.entries()) {
      await expect(
        services.createOrdersFromCheckout(checkout(`chk_over_${index}`, ["lst_cart"]), context),
      ).rejects.toThrow("No checkout lines are currently fulfillable.");
      expect(await signalTypes(store, seller)).toEqual(["ordering.seller-capacity.reached"]);
      await releaseSellerOrderCapacityClaim(pools.ordering, orderId, new Date().toISOString());
      await services.reconcileSellerOrderCapacitySignal(seller, context);
      expect(await services.getSellerOpenOrderCount(seller)).toBe(1 - index);
    }
    expect(await signalTypes(store, seller)).toEqual([
      "ordering.seller-capacity.reached",
      "ordering.seller-capacity.cleared",
    ]);
    expect(
      (await services.createOrdersFromCheckout(checkout("chk_after", ["lst_cart"]), context)).orderIds,
    ).toHaveLength(1);
  });

  it("orders every line of the largest cart a checkout takes from one seller", async () => {
    const seller = "acc_large_cart";
    const listingIds = Array.from({ length: 48 }, (_, index) => `lst_${String(index).padStart(26, "0")}`);
    for (const listingId of listingIds) await supply(listingId, seller);
    await setSellerCap(pools.ordering, seller, null);
    const names = {
      itemTitle: "Blastoise ex, Stellar Crown Special Illustration Rare",
      itemSubtitle: "Pokemon, 2024, English, card 200 of 165",
      productSummary: "Near Mint, Holofoil, English",
    };
    const selectedOptions = ["condition", "finish", "language"].map((name) => ({
      dimensionId: `dim_${name.padEnd(26, "0")}`,
      optionId: `opt_${name.padEnd(26, "0")}`,
    }));
    await pools.ordering.query(
      "UPDATE ordering_market_listing_inputs SET item_title = $1, item_subtitle = $2, selected_options = $3::jsonb",
      [names.itemTitle, names.itemSubtitle, JSON.stringify(selectedOptions)],
    );
    const store = createPostgresEventStore({ pool: pools.ordering });
    const cart = checkout("chk_large_cart", listingIds);

    const { orderIds } = await runtime(store).createOrdersFromCheckout(
      { ...cart, lines: cart.lines.map((line) => ({ ...line, ...names, selectedOptions })) },
      context,
    );

    expect(orderIds).toHaveLength(1);
    const [created] = await store.readStream({ streamId: `ordering.order-${orderIds[0]}` });
    expect(created).toMatchObject({ eventType: "ordering.order.created" });
    expect(JSON.stringify(created!.payload).length).toBeGreaterThan(EVENT_STORE_MAX_PAYLOAD_BYTES);
    const { lines } = created!.payload as Readonly<{ lines: readonly Readonly<{ listingId: string }>[] }>;
    expect(lines.map((line) => line.listingId).sort()).toEqual(listingIds);
  });

  it("9013 AC1 compares fresh checkout, single and batched offers across retained runtime and first dispatch", async () => {
    const sellerAccountId = "acc_9013_fresh";
    const listingIds = ["lst_checkout", "lst_offer", "lst_batch_a", "lst_batch_b"];
    for (const listingId of listingIds) await supply(listingId, sellerAccountId);
    await setSellerCap(pools.ordering, sellerAccountId, null);
    const store = createPostgresEventStore({ pool: pools.ordering });
    const services = runtime(store);
    const offer = (listingId: string) => acceptedOffer(listingId, sellerAccountId);
    const checkoutResult = await services.createOrdersFromCheckout(
      checkout("chk_9013_fresh", [listingIds[0]!]),
      context,
    );
    const singleResult = await services.createOrdersFromAcceptedOffer(offer(listingIds[1]!), context);
    const batchResult = await services.createOrdersFromAcceptedOfferBatch(
      { acceptanceBatchId: "ofb_9013_fresh", offers: listingIds.slice(2).map(offer) },
      context,
    );
    expect(checkoutResult.orderIds).toHaveLength(1);
    expect(singleResult.orderIds).toHaveLength(1);
    expect(batchResult.orderIds).toHaveLength(1);
    const orderIds = [...checkoutResult.orderIds, ...singleResult.orderIds, ...batchResult.orderIds];
    const orderProjection = buildOrderingOrderProjectionHandlers(pools.ordering);
    for (const orderId of orderIds) {
      const streamId = `ordering.order-${orderId}`;
      const created = (await store.readStream({ streamId })).find(
        (event) => event.eventType === "ordering.order.created",
      )!;
      const requests = created.payload.reservationRequests;
      expect(Array.isArray(requests)).toBe(true);
      if (!Array.isArray(requests)) throw new Error("Created order must contain reservation requests.");
      for (const request of requests) {
        if (
          !request ||
          typeof request !== "object" ||
          Array.isArray(request) ||
          typeof request.reservationRequestId !== "string"
        ) {
          throw new Error("Created order must identify each reservation request.");
        }
        await services.commandHandler({
          streamId,
          command: {
            type: "RecordReservationConfirmed",
            reservationRequestId: request.reservationRequestId,
            holdId: `hld_${request.reservationRequestId}`,
            confirmedAt: "2026-09-01T01:00:00.000Z",
          },
          context,
        });
      }
      await services.commandHandler({
        streamId,
        command: { type: "MarkReadyForFulfillment", readyForFulfillmentAt: "2026-09-01T02:00:00.000Z" },
        context,
      });
      for (const event of await store.readStream({ streamId })) {
        await orderProjection[event.eventType]?.(toTransportEvent(event));
      }
    }
    const observe = async (stage: string) => {
      const facts = await pools.ordering.query<{
        order_id: string;
        source_type: string;
        status: string;
        claim_status: string | null;
        shipment_status: string | null;
      }>(
        `SELECT orders.order_id, orders.source_type, orders.status,
                claims.status AS claim_status, shipment.shipment_status
         FROM ordering_order_pages AS orders
         LEFT JOIN ordering_seller_open_order_claims AS claims ON claims.order_id = orders.order_id
         LEFT JOIN ordering_fulfillment_cancellation_inputs AS shipment ON shipment.order_id = orders.order_id
         WHERE orders.seller_account_id = $1 ORDER BY orders.order_id`,
        [sellerAccountId],
      );
      const retainedServices = runtime(store);
      const app = new Hono<OrderingApiEnv>();
      app.use("*", async (c, next) => {
        c.set("actor", {
          sessionId: "ses_9013_control",
          tenantId: context.tenantId,
          userId: context.audit.performedByUserId,
          accountId: sellerAccountId,
          membershipId: "mem_9013_control",
          roleKey: "owner",
          permissions: ["orders.view"],
        });
        await next();
      });
      app.route("/account", createAccountSaleOrderRoutes(retainedServices));
      const response = await app.request("/account/sales/order-capacity");
      expect(response.status).toBe(200);
      const endpoint = await response.json();
      const openFacts = facts.rows.filter((row) => row.status !== "cancelled" && row.shipment_status !== "dispatched");
      const claims = await openClaimCount(pools.ordering, sellerAccountId);
      const sales = await retainedServices.listSales({ sellerAccountId });
      console.info(
        "9013 AC1 synthetic fresh/retained-runtime control",
        JSON.stringify({ stage, orderIds, endpoint, claims, facts: facts.rows }),
      );
      expect(facts.rows.map((row) => row.order_id).sort()).toEqual([...orderIds].sort());
      expect(sales.items.map((row) => row.order_id).sort()).toEqual([...orderIds].sort());
      expect(facts.rows.every((row) => row.status === "ready-for-fulfillment")).toBe(true);
      expect(endpoint).toEqual({ open_order_count: openFacts.length });
      expect(claims).toBe(openFacts.length);
      return facts.rows;
    };
    const before = await observe("before-first-dispatch");
    expect(before).toHaveLength(3);
    expect(before.every((row) => row.claim_status === "claimed" && row.shipment_status === null)).toBe(true);
    expect(before.filter((row) => row.source_type === "offer-acceptance")).toHaveLength(2);
    const fulfillment = buildOrderingFulfillmentCancellationProjectionHandlers(pools.ordering);
    const dispatchedOrderId = orderIds[0]!;
    await fulfillment["fulfillment.shipment.created"]!(
      buildTransportEvent("fulfillment.shipment.created", {
        orderId: dispatchedOrderId,
        shipmentId: "shp_9013_control",
        createdAt: "2026-09-01T03:00:00.000Z",
      }),
    );
    const dispatch = buildTransportEvent("fulfillment.shipment.dispatched", {
      shipmentId: "shp_9013_control",
      dispatchedAt: "2026-09-01T04:00:00.000Z",
    });
    await fulfillment[dispatch.type]!(dispatch);
    const after = await observe("after-first-dispatch");
    expect(after.find((row) => row.order_id === dispatchedOrderId)).toMatchObject({
      claim_status: "released",
      shipment_status: "dispatched",
    });
    await fulfillment[dispatch.type]!(dispatch);
    expect(await observe("after-dispatch-replay")).toEqual(after);
  });

  it("F1 reconciles and completes zero-Order compensation with a one-connection Postgres pool", async () => {
    const pool = createPgPool(databaseUrls.ordering, { max: 1, connectionTimeoutMillis: 1000 });
    try {
      await supply();
      const store = createPostgresEventStore({ pool });
      await claimSellerOrderCapacity(pool, [{ sellerAccountId: "acc_lst_a", orderIds: ["ord_pool_control"] }]);
      await runtime(store, pool).reconcileSellerOrderCapacitySignal("acc_lst_a", context);
      expect(await signalTypes(store)).toEqual(["ordering.seller-capacity.reached"]);
      await releaseSellerOrderCapacityClaim(pool, "ord_pool_control", new Date().toISOString());
      await runtime(store, pool).reconcileSellerOrderCapacitySignal("acc_lst_a", context);

      const appendFailure = new Error("first append failed");
      const failing = {
        ...store,
        appendToStreamInTransaction: async (
          client: PgQueryable,
          input: Parameters<EventStore["appendToStream"]>[0],
        ) => {
          if (input.streamId.startsWith("ordering.order-")) throw appendFailure;
          return store.appendToStreamInTransaction(client, input);
        },
      };
      await expect(runtime(failing, pool).createOrdersFromCheckout(checkout(), context)).rejects.toBe(appendFailure);
      expect(await getOrderSourceClaim(pool, "cart-checkout", "chk_failed")).toBeNull();
      expect(await openClaimCount(pool, "acc_lst_a")).toBe(0);
      expect((await snapshot()).orders).toEqual([]);
      expect((await snapshot()).purchase).toEqual([]);
      expect(await signalTypes(store)).toEqual([
        "ordering.seller-capacity.reached",
        "ordering.seller-capacity.cleared",
        "ordering.seller-capacity.reached",
        "ordering.seller-capacity.cleared",
      ]);
    } finally {
      await closeMultiContextTestPools({ ordering: pool });
    }
  });

  it.each([false, true])(
    "AC1 releases zero-Order claims and admits the source the next day; explicit IDs=%s",
    async (explicitIds) => {
      await supply();
      const params = { ...checkout(), ...(explicitIds ? { orderIdsOverride: ["ord_seed" as OrderId] } : {}) };
      const store = createPostgresEventStore({ pool: pools.ordering });
      const failing = {
        ...store,
        appendToStreamInTransaction: async (
          client: PgQueryable,
          input: Parameters<EventStore["appendToStream"]>[0],
        ) => {
          if (input.streamId.startsWith("ordering.order-")) throw new Error("first append failed");
          return store.appendToStreamInTransaction(client, input);
        },
      };
      await expect(runtime(failing).createOrdersFromCheckout(params, context)).rejects.toThrow("first append failed");
      const after = await snapshot();
      expect(after.orders).toEqual([]);
      expect(after.sources).toEqual([]);
      expect(after.purchase).toEqual([]);
      expect(after.capacity).toEqual([]);
      expect(after.usage).toEqual([expect.objectContaining({ day_quantity: 0, customer_account_quantity: 0 })]);
      expect(await signalTypes(store)).toEqual([
        "ordering.seller-capacity.reached",
        "ordering.seller-capacity.cleared",
      ]);
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(new Date(Date.now() + 86_400_000));
        const created = await runtime().createOrdersFromCheckout(params, context);
        expect(created.orderIds).toHaveLength(1);
        if (explicitIds) expect(created.orderIds).toEqual(["ord_seed"]);
        expect(
          (await store.readStream({ streamId: `ordering.order-${created.orderIds[0]}` })).map(
            (event) => event.eventType,
          ),
        ).toEqual(["ordering.order.created", "ordering.order.line-item-amounts-published"]);
        expect(await openClaimCount(pools.ordering, "acc_lst_a")).toBe(1);
        expect((await getOrderSourceClaim(pools.ordering, "cart-checkout", "chk_failed"))?.status).toBe("created");
        expect((await runtime().createOrdersFromCheckout(params, context)).orderIds).toEqual(created.orderIds);
        expect(await signalTypes(store)).toEqual([
          "ordering.seller-capacity.reached",
          "ordering.seller-capacity.cleared",
          "ordering.seller-capacity.reached",
        ]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("AC3 retains compensating identity across signal failures and serializes retries with an unrelated buyer", async () => {
    await supply();
    const store = createPostgresEventStore({ pool: pools.ordering });
    const originalError = new Error("first append failed", { cause: new Error("append cause") });
    const signalError = new Error("signal failed");
    const failing = {
      ...store,
      appendToStreamInTransaction: async (client: PgQueryable, input: Parameters<EventStore["appendToStream"]>[0]) => {
        if (input.streamId.startsWith("ordering.order-")) throw originalError;
        if (input.events.some((event) => event.eventType === "ordering.seller-capacity.cleared")) throw signalError;
        return store.appendToStreamInTransaction(client, input);
      },
    };
    await expect(runtime(failing).createOrdersFromCheckout(checkout(), context)).rejects.toMatchObject({
      cause: { errors: [originalError, signalError] },
    });
    const claim = (await getOrderSourceClaim(pools.ordering, "cart-checkout", "chk_failed"))!;
    expect(claim.status).toBe("compensating");
    const beforeRetry = await snapshot();
    expect(beforeRetry.orders).toEqual([]);
    expect(beforeRetry.purchase).toEqual([]);
    expect(beforeRetry.capacity).toEqual([
      expect.objectContaining({ order_id: claim.orderIds[0], status: "released" }),
    ]);
    await expect(runtime(failing).createOrdersFromCheckout(checkout(), context)).rejects.toThrow("signal failed");
    expect(await snapshot()).toEqual(beforeRetry);
    await Promise.all([
      compensatePendingOrderSourceClaim(pools.ordering, claim, async () => false, reconcileCompensatedSeller),
      compensatePendingOrderSourceClaim(pools.ordering, claim, async () => false, reconcileCompensatedSeller),
      runtime().createOrdersFromCheckout(
        { ...checkout("chk_other"), buyerAccountId: "acc_other" as AccountId },
        context,
      ),
    ]);
    const after = await snapshot();
    expect(after.capacity).toHaveLength(1);
    expect(after.capacity.some((row) => row.order_id === claim.orderIds[0])).toBe(false);
    expect(await openClaimCount(pools.ordering, "acc_lst_a")).toBe(1);
    expect(after.orders).toHaveLength(1);
    expect(after.sources).toEqual([expect.objectContaining({ source_reference_id: "chk_other", status: "created" })]);
    expect(after.purchase).toEqual([
      { source_reference_id: "chk_other", buyer_account_id: "acc_other", status: "claimed" },
    ]);
    expect((await signalTypes(store)).at(-1)).toBe("ordering.seller-capacity.reached");
    await compensatePendingOrderSourceClaim(pools.ordering, claim, async () => false, reconcileCompensatedSeller);
    expect(await snapshot()).toEqual(after);
  });

  it.each(["reached", "cleared"])(
    "AC3 checkout retries reconcile a failed %s signal before readmission",
    async (failedSignal) => {
      await supply();
      const store = createPostgresEventStore({ pool: pools.ordering });
      const failing = {
        ...store,
        appendToStreamInTransaction: async (
          client: PgQueryable,
          input: Parameters<EventStore["appendToStream"]>[0],
        ) => {
          if (input.streamId.startsWith("ordering.order-")) throw new Error("first append failed");
          if (input.events.some((event) => event.eventType === `ordering.seller-capacity.${failedSignal}`)) {
            throw new Error("signal failed");
          }
          return store.appendToStreamInTransaction(client, input);
        },
      };
      await expect(runtime(failing).createOrdersFromCheckout(checkout(), context)).rejects.toThrow(
        failedSignal === "cleared" ? "first append failed" : "signal failed",
      );
      const afterFailure = await snapshot();
      expect(afterFailure.orders).toEqual([]);
      expect(afterFailure.capacity).toEqual(
        failedSignal === "cleared" ? [expect.objectContaining({ status: "released" })] : [],
      );
      expect(afterFailure.purchase).toEqual([]);
      expect(afterFailure.sources).toEqual(
        failedSignal === "cleared" ? [expect.objectContaining({ status: "compensating" })] : [],
      );
      const result = await runtime().createOrdersFromCheckout(checkout(), context);
      expect(result.orderIds).toHaveLength(1);
      expect(
        (await store.readStream({ streamId: `ordering.order-${result.orderIds[0]}` })).map((event) => event.eventType),
      ).toEqual(["ordering.order.created", "ordering.order.line-item-amounts-published"]);
      expect(await signalTypes(store)).toEqual(
        failedSignal === "cleared"
          ? ["ordering.seller-capacity.reached", "ordering.seller-capacity.cleared", "ordering.seller-capacity.reached"]
          : ["ordering.seller-capacity.reached"],
      );
      expect(await openClaimCount(pools.ordering, "acc_lst_a")).toBe(1);
      expect((await getOrderSourceClaim(pools.ordering, "cart-checkout", "chk_failed"))?.status).toBe("created");
    },
  );

  it("AC2 leaves a running creation alone however old its claim is, and keeps no Order when a later one fails", async () => {
    await supply();
    await supply("lst_b");
    const store = createPostgresEventStore({ pool: pools.ordering });
    let entered!: () => void;
    let resume!: () => void;
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const resumed = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let orderAppends = 0;
    const failing = {
      ...store,
      appendToStreamInTransaction: async (client: PgQueryable, input: Parameters<EventStore["appendToStream"]>[0]) => {
        if (input.streamId.startsWith("ordering.order-")) {
          if (++orderAppends === 1) {
            entered();
            await resumed;
          } else throw new Error("second append failed");
        } else if (orderAppends === 0) await ageSourceClaims(client);
        return store.appendToStreamInTransaction(client, input);
      },
    };
    const params = checkout("chk_partial", ["lst_a", "lst_b"]);
    const pending = expect(runtime(failing).createOrdersFromCheckout(params, context)).rejects.toThrow(
      "second append failed",
    );
    await waiting;
    try {
      const before = await snapshot();
      expect(before.orders).toEqual([]);
      expect(before.capacity.filter((row) => row.status === "claimed")).toHaveLength(2);
      await expect(runtime().createOrdersFromCheckout(params, context)).rejects.toThrow("already in progress");
      expect(await snapshot()).toEqual(before);
    } finally {
      resume();
    }
    await pending;
    expect(await snapshot()).toMatchObject({ orders: [], capacity: [], purchase: [], sources: [] });
    expect((await runtime().createOrdersFromCheckout(params, context)).orderIds).toHaveLength(2);
    expect((await snapshot()).orders).toHaveLength(2);
  });

  it.each([
    ["cart-checkout", "before any order", 1],
    ["cart-checkout", "after the first of two orders", 2],
    ["buy-now", "before any order", 1],
  ] as const)("a %s checkout stopped %s is finished by a later retry", async (sourceType, _when, nth) => {
    await supply();
    await supply("lst_b");
    const store = createPostgresEventStore({ pool: pools.ordering });
    const params = { ...checkout("chk_stopped", ["lst_a", "lst_b"]), sourceType };
    const db = stopAtOrder(nth);
    await expect(
      runtime(createPostgresEventStore({ pool: db }), db).createOrdersFromCheckout(params, context),
    ).rejects.toThrow();

    const stopped = await snapshot();
    expect(stopped.orders).toEqual([]);
    expect(stopped.sources).toEqual([expect.objectContaining({ status: "pending" })]);
    expect(stopped.capacity).toHaveLength(2);
    expect(stopped.purchase).toHaveLength(2);
    // Too soon to tell a stopped creation from a running one.
    await expect(runtime().createOrdersFromCheckout(params, context)).rejects.toThrow("already in progress");
    expect(await snapshot()).toEqual(stopped);

    await ageSourceClaims();
    const { orderIds } = await runtime().createOrdersFromCheckout(params, context);
    expect(orderIds).toHaveLength(2);
    const finished = await snapshot();
    expect(finished.orders.map((row) => row.stream_id)).toEqual(orderIds.map((id) => `ordering.order-${id}`).sort());
    expect(finished.sources).toEqual([expect.objectContaining({ status: "created", order_ids: orderIds })]);
    expect(finished.capacity.map((row) => [row.order_id, row.status])).toEqual(
      [...orderIds].sort().map((id) => [id, "claimed"]),
    );
    expect(finished.purchase.map((row) => row.status)).toEqual(["claimed", "claimed"]);
    expect(finished.usage).toEqual([
      expect.objectContaining({ day_quantity: 1, customer_account_quantity: 1 }),
      expect.objectContaining({ day_quantity: 1, customer_account_quantity: 1 }),
    ]);
    expect((await signalTypes(store)).at(-1)).toBe("ordering.seller-capacity.reached");
    expect((await runtime().createOrdersFromCheckout(params, context)).orderIds).toEqual(orderIds);
    expect(await snapshot()).toEqual(finished);
  });

  const none = { checked: 0, released: 0, kept: 0, failed: 0 };

  /** Creates the orders of two sellers and calls `between` whenever no transaction of the creation is open. */
  async function createSlowly(between: (params: ReturnType<typeof checkout>) => Promise<void>) {
    await supply();
    await supply("lst_b");
    const params = checkout("chk_slow", ["lst_a", "lst_b"]);
    const slow: PgTransactionalPool = {
      query: pools.ordering.query.bind(pools.ordering),
      connect: async () => {
        await between(params);
        return pools.ordering.connect();
      },
    };
    return runtime(undefined, slow).createOrdersFromCheckout(params, context);
  }

  it("leaves a creation alone that goes on to its next seller after 29 minutes", async () => {
    const claimed = new Set<number>();
    const { orderIds } = await createSlowly(async () => {
      claimed.add((await snapshot()).capacity.length);
      await ageSourceClaims(pools.ordering, "29 minutes");
      await expect(runtime().releaseInterruptedOrderCreations({}, context)).resolves.toEqual(none);
    });
    expect(orderIds).toHaveLength(2);
    expect([...claimed]).toEqual([0, 1, 2]);
  });

  it("leaves a creation alone, however long it has run, when it has just finished a step", async () => {
    const steps: string[] = ["0 limits, 0 sellers"];
    const { orderIds } = await createSlowly(async (params) => {
      const before = await snapshot();
      const step = `${before.purchase.length} limits, ${before.capacity.length} sellers`;
      if (step !== steps.at(-1)) {
        steps.push(step);
        await expect(runtime().releaseInterruptedOrderCreations({}, context)).resolves.toEqual(none);
        await expect(runtime().createOrdersFromCheckout(params, context)).rejects.toThrow("already in progress");
        expect(await snapshot()).toEqual(before);
      }
      // Only the next step can make the claim recent again.
      await ageSourceClaims();
    });
    expect(orderIds).toHaveLength(2);
    expect(steps).toEqual(["0 limits, 0 sellers", "2 limits, 0 sellers", "2 limits, 1 sellers", "2 limits, 2 sellers"]);
  });

  /** Leaves what a checkout reserved behind, as a process does that stops before it saves the orders. */
  async function stopCreation(checkoutSessionId: string, listingIds?: string[]) {
    const db = stopAtOrder(1);
    await expect(
      runtime(createPostgresEventStore({ pool: db }), db).createOrdersFromCheckout(
        checkout(checkoutSessionId, listingIds),
        context,
      ),
    ).rejects.toThrow();
  }

  it("releases what a stopped creation reserved when its buyer never tries again", async () => {
    await supply();
    await supply("lst_b");
    const store = createPostgresEventStore({ pool: pools.ordering });
    await stopCreation("chk_stopped", ["lst_a", "lst_b"]);
    const stopped = await snapshot();
    expect(stopped.capacity).toHaveLength(2);
    expect(stopped.purchase).toHaveLength(2);

    // Old enough for a retry, and too soon for this.
    await ageSourceClaims(pools.ordering, "29 minutes");
    await expect(runtime().releaseInterruptedOrderCreations({}, context)).resolves.toEqual(none);
    expect(await snapshot()).toEqual(stopped);

    await ageSourceClaims();
    const passes = await Promise.all([
      runtime().releaseInterruptedOrderCreations({}, context),
      runtime().releaseInterruptedOrderCreations({}, context),
    ]);
    expect(passes.map(({ failed }) => failed)).toEqual([0, 0]);
    const unused = expect.objectContaining({ day_quantity: 0, customer_account_quantity: 0 });
    expect(await snapshot()).toEqual({ orders: [], sources: [], capacity: [], purchase: [], usage: [unused, unused] });
    for (const seller of ["acc_lst_a", "acc_lst_b"])
      expect(await signalTypes(store, seller)).toEqual([
        "ordering.seller-capacity.reached",
        "ordering.seller-capacity.cleared",
      ]);
    await expect(runtime().releaseInterruptedOrderCreations({}, context)).resolves.toEqual(none);

    const other = { ...checkout("chk_other"), buyerAccountId: "acc_other" as AccountId };
    expect((await runtime().createOrdersFromCheckout(other, context)).orderIds).toHaveLength(1);
    const late = checkout("chk_stopped", ["lst_b"]);
    expect((await runtime().createOrdersFromCheckout(late, context)).orderIds).toHaveLength(1);
  });

  it("releases nothing of a creation that still runs or that saved its orders", async () => {
    await supply();
    const store = createPostgresEventStore({ pool: pools.ordering });
    let entered!: () => void;
    let resume!: () => void;
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const resumed = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const slow = {
      ...store,
      appendToStreamInTransaction: async (client: PgQueryable, input: Parameters<EventStore["appendToStream"]>[0]) => {
        if (input.streamId.startsWith("ordering.order-")) {
          entered();
          await resumed;
        } else await ageSourceClaims(client);
        return store.appendToStreamInTransaction(client, input);
      },
    };
    const kept = { checked: 1, released: 0, kept: 1, failed: 0 };
    const pending = runtime(slow).createOrdersFromCheckout(checkout(), context);
    await waiting;
    try {
      const before = await snapshot();
      expect(before.capacity).toHaveLength(1);
      await expect(runtime().releaseInterruptedOrderCreations({}, context)).resolves.toEqual(kept);
      expect(await snapshot()).toEqual(before);
    } finally {
      resume();
    }
    expect((await pending).orderIds).toHaveLength(1);
    const created = await snapshot();
    expect(created.sources).toEqual([expect.objectContaining({ status: "created" })]);
    await ageSourceClaims();
    await expect(runtime().releaseInterruptedOrderCreations({}, context)).resolves.toMatchObject({ checked: 0 });

    // Older code saved the orders before it finished the claim.
    await pools.ordering.query("UPDATE ordering_order_source_claims SET status = 'pending'");
    await expect(runtime().releaseInterruptedOrderCreations({}, context)).resolves.toEqual(kept);
    expect(await snapshot()).toEqual({ ...created, sources: [{ ...created.sources[0]!, status: "pending" }] });
  });

  it("goes on after a stopped creation that cannot be released, and finishes it later", async () => {
    for (const listingId of ["lst_a", "lst_b"]) {
      await supply(listingId);
      await stopCreation(`chk_${listingId}`, [listingId]);
    }
    await ageSourceClaims();
    const store = createPostgresEventStore({ pool: pools.ordering });
    const refusing = {
      ...store,
      appendToStreamInTransaction: async (client: PgQueryable, input: Parameters<EventStore["appendToStream"]>[0]) => {
        if (input.streamId === "ordering.seller-capacity-acc_lst_a") throw new Error("signal failed");
        return store.appendToStreamInTransaction(client, input);
      },
    };
    const failing = runtime(refusing);
    const one = { checked: 1, released: 0, kept: 0, failed: 0 };
    await expect(failing.releaseInterruptedOrderCreations({ limit: 1 }, context)).resolves.toEqual({
      ...one,
      failed: 1,
    });
    await ageSourceClaims();
    await expect(failing.releaseInterruptedOrderCreations({ limit: 1 }, context)).resolves.toEqual({
      ...one,
      released: 1,
    });
    expect((await snapshot()).sources).toEqual([
      expect.objectContaining({ source_reference_id: "chk_lst_a", status: "compensating" }),
    ]);

    await expect(runtime().releaseInterruptedOrderCreations({}, context)).resolves.toEqual({ ...one, released: 1 });
    expect(await snapshot()).toMatchObject({ orders: [], sources: [], capacity: [], purchase: [] });
    expect((await signalTypes(store)).at(-1)).toBe("ordering.seller-capacity.cleared");
  });

  it.each([
    ["purchase limits", 1, 0, 0],
    ["seller capacity", 2, 1, 0],
    ["orders", 4, 1, 1],
  ])(
    "a creation that stalled before its %s writes nothing once a retry has replaced it",
    async (_step, nthConnection, purchaseClaims, capacityClaims) => {
      await supply();
      let entered!: () => void;
      let resume!: () => void;
      const waiting = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const resumed = new Promise<void>((resolve) => {
        resume = resolve;
      });
      let connections = 0;
      const stalling: PgTransactionalPool = {
        query: pools.ordering.query.bind(pools.ordering),
        connect: async () => {
          if (++connections === nthConnection) {
            entered();
            await resumed;
          }
          return pools.ordering.connect();
        },
      };
      const stalled = expect(
        runtime(undefined, stalling).createOrdersFromCheckout(checkout(), context),
      ).rejects.toThrow("already in progress");
      await waiting;
      try {
        const before = await snapshot();
        expect(before.orders).toEqual([]);
        expect(before.purchase).toHaveLength(purchaseClaims);
        expect(before.capacity).toHaveLength(capacityClaims);
        await ageSourceClaims();
        const { orderIds } = await runtime().createOrdersFromCheckout(checkout(), context);
        expect(orderIds).toHaveLength(1);
        const replaced = await snapshot();
        resume();
        await stalled;
        expect(await snapshot()).toEqual(replaced);
        expect((await runtime().createOrdersFromCheckout(checkout(), context)).orderIds).toEqual(orderIds);
      } finally {
        resume();
      }
    },
  );

  it("AC1 rolls back capacity, purchase usage and source transition together if compensation fails", async () => {
    await supply();
    const store = createPostgresEventStore({ pool: pools.ordering });
    const failing = {
      ...store,
      appendToStreamInTransaction: async (client: PgQueryable, input: Parameters<EventStore["appendToStream"]>[0]) => {
        if (input.streamId.startsWith("ordering.order-")) throw new Error("first append failed");
        return store.appendToStreamInTransaction(client, input);
      },
    };
    const wrap =
      (db: PgQueryable): PgQueryable["query"] =>
      async <Row = Record<string, unknown>>(sql: string, values?: readonly unknown[]) => {
        if (sql.includes("SET status = 'compensating'")) throw new Error("compensation failed");
        return db.query<Row>(sql, values);
      };
    const db: PgTransactionalPool = {
      query: wrap(pools.ordering),
      connect: async () => {
        const client = await pools.ordering.connect();
        return { query: wrap(client), release: client.release.bind(client) };
      },
    };
    await expect(runtime(failing, db).createOrdersFromCheckout(checkout(), context)).rejects.toMatchObject({
      message: 'Order source compensation failed after "first append failed": compensation failed',
    });
    const after = await snapshot();
    expect(after.orders).toEqual([]);
    expect(after.capacity).toEqual([expect.objectContaining({ status: "claimed" })]);
    expect(after.purchase).toEqual([expect.objectContaining({ status: "claimed" })]);
    expect(after.sources).toEqual([expect.objectContaining({ status: "pending" })]);
    expect(after.usage).toEqual([expect.objectContaining({ day_quantity: 1, customer_account_quantity: 1 })]);
    const claim = (await getOrderSourceClaim(pools.ordering, "cart-checkout", "chk_failed"))!;
    await compensatePendingOrderSourceClaim(pools.ordering, claim, async () => false, reconcileCompensatedSeller);
    expect(await openClaimCount(pools.ordering, "acc_lst_a")).toBe(0);
    expect((await snapshot()).sources).toEqual([]);
  });

  it("does not call a checkout refused when what it had claimed could not be given back", async () => {
    await supply();
    // Another order takes the seller's last place after this checkout was looked at and before it claims one.
    let others = 0;
    const wrap =
      (db: PgQueryable): PgQueryable["query"] =>
      async <Row = Record<string, unknown>>(sql: string, values?: readonly unknown[]) => {
        if (sql.includes("INSERT INTO ordering_order_source_claims") && others++ === 0) {
          await runtime().createOrdersFromCheckout(checkout("chk_first"), context);
        }
        if (sql.includes("SET status = 'compensating'")) throw new Error("compensation failed");
        return db.query<Row>(sql, values);
      };
    const failing: PgTransactionalPool = {
      query: wrap(pools.ordering),
      connect: async () => {
        const client = await pools.ordering.connect();
        return { query: wrap(client), release: client.release.bind(client) };
      },
    };
    const refusal = "No checkout lines are currently fulfillable.";
    const refused = runtime(undefined, failing).createOrdersFromCheckout(checkout("chk_second"), context);
    await expect(refused).rejects.toMatchObject({
      name: "Error",
      cause: {
        errors: [
          expect.objectContaining({ name: "OrderingDomainError", message: refusal }),
          expect.objectContaining({ message: "compensation failed" }),
        ],
      },
    });
    await expect(runtime().createOrdersFromCheckout(checkout("chk_third"), context)).rejects.toMatchObject({
      name: "OrderingDomainError",
      message: refusal,
    });
  });

  it("migrates pending and created sources and reapplies the compensating status constraint", async () => {
    const db = pools.ordering;
    await db.query(`ALTER TABLE ordering_order_source_claims DROP CONSTRAINT ordering_order_source_claims_status_check;
      ALTER TABLE ordering_order_source_claims ADD CONSTRAINT ordering_order_source_claims_status_check CHECK (status IN ('pending', 'created'))`);
    await db.query(`INSERT INTO ordering_order_source_claims (source_type, source_reference_id, buyer_account_id, order_ids, status)
      VALUES ('cart-checkout', 'chk_pending', 'acc_buyer', '["ord_pending"]', 'pending'),
             ('cart-checkout', 'chk_created', 'acc_buyer', '["ord_created"]', 'created')`);
    const migration = orderingOrderSchemaMigrations.find(
      (item) => item.migrationId === "20260927_ordering_order_source_compensation",
    )!;
    for (const sql of migration.statements) await db.query(sql);
    await db.query(`INSERT INTO ordering_order_source_claims (source_type, source_reference_id, buyer_account_id, order_ids, status)
      VALUES ('cart-checkout', 'chk_compensating', 'acc_buyer', '["ord_compensating"]', 'compensating')`);
    for (const sql of migration.statements) await db.query(sql);
    expect((await snapshot()).sources.map((row) => row.status)).toEqual(["compensating", "created", "pending"]);
    await expect(db.query("UPDATE ordering_order_source_claims SET status = 'invalid'")).rejects.toThrow(
      "ordering_order_source_claims_status_check",
    );
  });

  it("takes no lock and claims freely when no cap is set (unlimited)", async () => {
    const db = pools.ordering;

    expect(await loadSellerOrderCapacityCap(db, "acc_seller")).toBeNull();

    const result = await claimSellerOrderCapacity(db, [
      { sellerAccountId: "acc_seller", orderIds: ["ord_1", "ord_2"] },
    ]);

    expect(result.rejectedSellerAccountIds).toEqual([]);
    expect(await openClaimCount(db, "acc_seller")).toBe(2);
    // No capacity row is created just from an unlimited claim -- the fast
    // pre-check short-circuits before the seed-and-lock step.
    const capacityRow = await db.query(
      `SELECT 1 FROM ordering_seller_order_capacity_inputs WHERE seller_account_id = $1`,
      ["acc_seller"],
    );
    expect(capacityRow.rowCount).toBe(0);
  });

  it("claims up to the cap and rejects the group once it would be exceeded", async () => {
    const db = pools.ordering;
    await setSellerCap(db, "acc_seller", 2);

    const first = await claimSellerOrderCapacity(db, [{ sellerAccountId: "acc_seller", orderIds: ["ord_1", "ord_2"] }]);
    expect(first.rejectedSellerAccountIds).toEqual([]);
    expect(await openClaimCount(db, "acc_seller")).toBe(2);

    const second = await claimSellerOrderCapacity(db, [{ sellerAccountId: "acc_seller", orderIds: ["ord_3"] }]);
    expect(second.rejectedSellerAccountIds).toEqual(["acc_seller"]);
    expect(await openClaimCount(db, "acc_seller")).toBe(2);
  });

  it("claims a group that may exceed the cap, which then keeps every other group out until enough are released", async () => {
    const db = pools.ordering;
    await setSellerCap(db, "acc_seller", 1);
    const binding = { sellerAccountId: "acc_seller", orderIds: ["ord_1", "ord_2", "ord_3"], mayExceedCap: true };
    const cart = { sellerAccountId: "acc_seller", orderIds: ["ord_cart"] };

    expect((await claimSellerOrderCapacity(db, [binding])).rejectedSellerAccountIds).toEqual([]);
    expect(await openClaimCount(db, "acc_seller")).toBe(3);
    for (const orderId of binding.orderIds) {
      expect(await reconcileSellerOrderCapacity(db, "acc_seller")).toEqual({ atCapacity: true });
      expect((await claimSellerOrderCapacity(db, [cart])).rejectedSellerAccountIds).toEqual(["acc_seller"]);
      await releaseSellerOrderCapacityClaim(db, orderId, new Date().toISOString());
    }
    expect(await reconcileSellerOrderCapacity(db, "acc_seller")).toEqual({ atCapacity: false });
    expect((await claimSellerOrderCapacity(db, [cart])).rejectedSellerAccountIds).toEqual([]);
  });

  it("races a cart for the last place against a group that may exceed the cap: the group always claims", async () => {
    const db = pools.ordering;
    await setSellerCap(db, "acc_seller", 1);
    const [binding, cart] = await Promise.all([
      claimSellerOrderCapacity(db, [{ sellerAccountId: "acc_seller", orderIds: ["ord_offer"], mayExceedCap: true }]),
      claimSellerOrderCapacity(db, [{ sellerAccountId: "acc_seller", orderIds: ["ord_cart"] }]),
    ]);
    expect(binding.rejectedSellerAccountIds).toEqual([]);
    expect(await openClaimCount(db, "acc_seller")).toBe(cart.rejectedSellerAccountIds.length === 0 ? 2 : 1);
  });

  it("claims a multi-order seller group atomically -- all or nothing", async () => {
    const db = pools.ordering;
    await setSellerCap(db, "acc_seller", 2);

    const result = await claimSellerOrderCapacity(db, [
      { sellerAccountId: "acc_seller", orderIds: ["ord_1", "ord_2", "ord_3"] },
    ]);

    expect(result.rejectedSellerAccountIds).toEqual(["acc_seller"]);
    expect(await openClaimCount(db, "acc_seller")).toBe(0);
  });

  it("isolates rejection per seller group -- other sellers in the same call still claim", async () => {
    const db = pools.ordering;
    await setSellerCap(db, "acc_seller_full", 1);
    await claimSellerOrderCapacity(db, [{ sellerAccountId: "acc_seller_full", orderIds: ["ord_0"] }]);

    const result = await claimSellerOrderCapacity(db, [
      { sellerAccountId: "acc_seller_full", orderIds: ["ord_1"] },
      { sellerAccountId: "acc_seller_open", orderIds: ["ord_2"] },
    ]);

    expect(result.rejectedSellerAccountIds).toEqual(["acc_seller_full"]);
    expect(await openClaimCount(db, "acc_seller_full")).toBe(1);
    expect(await openClaimCount(db, "acc_seller_open")).toBe(1);
  });

  it("races two concurrent claims for the last capacity slot -- exactly one wins, no deadlock", async () => {
    const db = pools.ordering;
    await setSellerCap(db, "acc_seller", 1);

    const [first, second] = await Promise.all([
      claimSellerOrderCapacity(db, [{ sellerAccountId: "acc_seller", orderIds: ["ord_a"] }]),
      claimSellerOrderCapacity(db, [{ sellerAccountId: "acc_seller", orderIds: ["ord_b"] }]),
    ]);

    const outcomes = [first, second];
    const winners = outcomes.filter((outcome) => outcome.rejectedSellerAccountIds.length === 0);
    const losers = outcomes.filter((outcome) => outcome.rejectedSellerAccountIds.length > 0);

    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0]?.rejectedSellerAccountIds).toEqual(["acc_seller"]);
    expect(await openClaimCount(db, "acc_seller")).toBe(1);
  });

  it("releases idempotently -- a second release for the same order is a no-op", async () => {
    const db = pools.ordering;
    await setSellerCap(db, "acc_seller", 1);
    await claimSellerOrderCapacity(db, [{ sellerAccountId: "acc_seller", orderIds: ["ord_1"] }]);

    const releasedAt = new Date().toISOString();
    const firstRelease = await releaseSellerOrderCapacityClaim(db, "ord_1", releasedAt);
    const secondRelease = await releaseSellerOrderCapacityClaim(db, "ord_1", releasedAt);

    expect(firstRelease).toBe("acc_seller");
    expect(secondRelease).toBeNull();
    expect(await openClaimCount(db, "acc_seller")).toBe(0);
  });

  it("releasing an order that was never claimed is a no-op", async () => {
    const db = pools.ordering;

    const released = await releaseSellerOrderCapacityClaim(db, "ord_never_claimed", new Date().toISOString());

    expect(released).toBeNull();
  });

  it("frees the slot on release so a subsequent claim can succeed", async () => {
    const db = pools.ordering;
    await setSellerCap(db, "acc_seller", 1);
    await claimSellerOrderCapacity(db, [{ sellerAccountId: "acc_seller", orderIds: ["ord_1"] }]);

    const rejected = await claimSellerOrderCapacity(db, [{ sellerAccountId: "acc_seller", orderIds: ["ord_2"] }]);
    expect(rejected.rejectedSellerAccountIds).toEqual(["acc_seller"]);

    await releaseSellerOrderCapacityClaim(db, "ord_1", new Date().toISOString());

    const accepted = await claimSellerOrderCapacity(db, [{ sellerAccountId: "acc_seller", orderIds: ["ord_2"] }]);
    expect(accepted.rejectedSellerAccountIds).toEqual([]);
    expect(await openClaimCount(db, "acc_seller")).toBe(1);
  });

  it("reconciles at-capacity true once the open count reaches the cap", async () => {
    const db = pools.ordering;
    await setSellerCap(db, "acc_seller", 1);

    expect(await reconcileSellerOrderCapacity(db, "acc_seller")).toEqual({ atCapacity: false });

    await claimSellerOrderCapacity(db, [{ sellerAccountId: "acc_seller", orderIds: ["ord_1"] }]);
    expect(await reconcileSellerOrderCapacity(db, "acc_seller")).toEqual({ atCapacity: true });

    await releaseSellerOrderCapacityClaim(db, "ord_1", new Date().toISOString());
    expect(await reconcileSellerOrderCapacity(db, "acc_seller")).toEqual({ atCapacity: false });
  });

  it("reconciles at-capacity false for an unlimited seller regardless of open count", async () => {
    const db = pools.ordering;

    await claimSellerOrderCapacity(db, [{ sellerAccountId: "acc_seller", orderIds: ["ord_1", "ord_2", "ord_3"] }]);

    expect(await reconcileSellerOrderCapacity(db, "acc_seller")).toEqual({ atCapacity: false });
  });

  it("backfill seeds claims from open orders idempotently, ignoring cancelled and dispatched ones", async () => {
    const db = pools.ordering;
    const now = new Date().toISOString();

    await db.query(
      `INSERT INTO ordering_order_pages (
         order_id, display_reference, source_type, source_reference_id, buyer_account_id, seller_account_id,
         shipping_option, item_subtotal_amount, shipping_base_amount, shipping_discount_amount,
         shipping_charge_amount, total_amount, marketplace_sales_fee_amount, seller_net_amount,
         terms_resolved_at, status, created_at, updated_at
       ) VALUES
         ('ord_open', 'CS-OPEN', 'cart-checkout', 'chk_1', 'acc_buyer', 'acc_seller', 'standard', '10.00', '4.99', '0.00', '4.99', '14.99', '1.00', '9.00', $1, 'pending-payment', $1, $1),
         ('ord_cancelled', 'CS-CANC', 'cart-checkout', 'chk_2', 'acc_buyer', 'acc_seller', 'standard', '10.00', '4.99', '0.00', '4.99', '14.99', '1.00', '9.00', $1, 'cancelled', $1, $1),
         ('ord_dispatched', 'CS-DISP', 'cart-checkout', 'chk_3', 'acc_buyer', 'acc_seller', 'standard', '10.00', '4.99', '0.00', '4.99', '14.99', '1.00', '9.00', $1, 'ready-for-fulfillment', $1, $1)`,
      [now],
    );
    await db.query(
      `INSERT INTO ordering_fulfillment_cancellation_inputs (
         order_id, shipment_id, shipment_status, package_status, created_at, updated_at
       ) VALUES ('ord_dispatched', 'shp_1', 'dispatched', 'packed', $1, $1)`,
      [now],
    );

    const firstRun = await backfillSellerOpenOrderClaims(db);
    expect(firstRun).toEqual(["acc_seller"]);
    expect(await openClaimCount(db, "acc_seller")).toBe(1);

    const claimedOrderId = await db.query<{ order_id: string }>(
      `SELECT order_id FROM ordering_seller_open_order_claims WHERE seller_account_id = $1 AND status = 'claimed'`,
      ["acc_seller"],
    );
    expect(claimedOrderId.rows[0]?.order_id).toBe("ord_open");

    // Idempotent re-run: no duplicate rows, no error.
    const secondRun = await backfillSellerOpenOrderClaims(db);
    expect(secondRun).toEqual([]);
    expect(await openClaimCount(db, "acc_seller")).toBe(1);
  });
});
