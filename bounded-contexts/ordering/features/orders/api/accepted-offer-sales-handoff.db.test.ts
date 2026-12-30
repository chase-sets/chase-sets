import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { defineBoundedContextModule, type BcApiEntry } from "@chase-sets/bounded-context-module";
import {
  attachReadConsistencyMiddleware,
  bootstrapContextDatabase,
  resetProjectionGroup,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createAccountUserTestRequestContext,
  createMountedContextTestRuntime,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { compactSubscriptionApplicationLedger } from "../../../../../infrastructure/bounded-context-runtime/subscription-store";
import { getEventCommitMetadata, recordCommittedEvents, runWithEventCommitMetadata } from "@chase-sets/event-core";
import { isTransientProjectionError } from "@chase-sets/event-core/projector";
import { globalPositionFromBigInt } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  CHASE_SETS_READ_AFTER_WRITE_HEADER,
  CHASE_SETS_READ_TARGET_CONTEXT_HEADER,
  encodeFreshWriteReceipt,
  type SourceCommitPosition,
} from "@chase-sets/http/responses";
import { Hono } from "hono";
import { module as orderingModule, contextManifest } from "../../../index";
import { buildOrderingApi, type OrderingApiEnv } from "../../../api";
import type { OrderingServices } from "../../../support/runtime-support/services";
import { createOfferOrderAdmission } from "./offer-order-admission";
import { context, productMeasureForCandidate, shipFromAddress, shippingAddress } from "./runtime-test-harness";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
const describeDb = databaseUrl ? describe : describe.skip;
const seller = "acc_handoff_seller";
const reactionName = "ordering-marketplace-offer-acceptance";
const projectionName = "ordering-order-projection";
const sourceModule = defineBoundedContextModule({
  manifest: { contextName: "marketplace", apiBasePath: "/api/marketplace", streamPrefix: "marketplace." },
  schemaSql: "",
  createServices: () => ({}),
  buildApis: (): readonly BcApiEntry[] => [],
});

describeDb("accepted Offer to receipted Sales on independent stores", () => {
  let pools: Readonly<Record<"marketplace" | "ordering", PgTransactionalPool>>;
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseUrl!, ["marketplace", "ordering"], "offer_sales_handoff");
    expect(urls.marketplace).not.toBe(urls.ordering);
    await ensureMultiContextTestDatabases(databaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(sourceModule, pools.marketplace);
    await bootstrapContextDatabase(orderingModule, pools.ordering);
  });
  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  function compose(poisonProjection = false, accountId = seller) {
    const module = {
      ...orderingModule,
      createServices: (...args: Parameters<typeof orderingModule.createServices>) => {
        const services = orderingModule.createServices(...args);
        return {
          ...services,
          projectors: services.projectors.map((projection) =>
            projection.projectionName !== projectionName || !poisonProjection
              ? projection
              : {
                  ...projection,
                  handlers: {
                    ...projection.handlers,
                    "ordering.order.created": async (
                      ...handlerArgs: Parameters<NonNullable<(typeof projection.handlers)[string]>>
                    ) => {
                      await projection.handlers["ordering.order.created"]!(...handlerArgs);
                      throw new Error("test-only Order projection failure");
                    },
                  },
                },
          ),
        };
      },
    };
    const otherSources = [
      ...new Set([
        ...contextManifest.eventSubscriptions.map((subscription) => subscription.sourceContextName),
        ...contextManifest.eventReactions.map((reaction) => reaction.sourceContextName),
      ]),
    ].filter((name) => name !== "ordering");
    const runtime = createMountedContextTestRuntime([
      ...otherSources.map((contextName) => ({
        contextName,
        module: sourceModule,
        pool: pools.marketplace,
        ports: {},
        mountRole: "source-only" as const,
      })),
      {
        contextName: "ordering",
        module,
        pool: pools.ordering,
        ports: { inventoryCleanupAuthority: { kind: "not-mounted" as const } },
      },
    ]);
    const reaction = runtime.subscriptionRunners.find((runner) => runner.projectionName === reactionName)!;
    const projection = runtime.subscriptionRunners.find((runner) => runner.projectionName === projectionName)!;
    expect(reaction).toBeDefined();
    expect(projection).toBeDefined();
    const services = runtime.mountedContexts.find((entry) => entry.contextName === "ordering")!
      .services as OrderingServices;
    const app = new Hono<OrderingApiEnv>();
    const actorContext = createAccountUserTestRequestContext({
      actor: { accountId, permissions: ["orders.view"] },
    });
    app.use("*", async (c, next) => {
      c.set("actor", actorContext.actor);
      c.set("context", actorContext.context);
      await next();
    });
    attachReadConsistencyMiddleware(
      app,
      [
        {
          contextName: "ordering",
          mountPath: "/api/marketplace",
          readFreshnessRoutes: orderingModule.apiMounts?.[0]?.readFreshnessRoutes,
        },
      ],
      runtime.projectionGroups,
      { timeoutMs: 0 },
    );
    app.route("/api/marketplace", buildOrderingApi(services));
    const supplyInputs = runtime.subscriptionRunners.filter((runner) =>
      ["ordering-marketplace-supply-input-projection", "ordering-inventory-supply-input-projection"].includes(
        runner.projectionName,
      ),
    );
    const reactionGroup = runtime.projectionGroups.find((group) => group.projectionName === reactionName)!;
    return { reaction, reactionGroup, projection, supplyInputs, app, services };
  }

  async function supply(suffix: string, inputs: readonly ("inventory" | "listing")[] = ["inventory", "listing"]) {
    const candidate = {
      listingId: `lst_${suffix}`,
      sellerAccountId: seller,
      inventoryItemId: `inv_${suffix}`,
      catalogItemId: `cat_${suffix}`,
      productId: `cat_${suffix}::`,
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
    if (inputs.includes("inventory")) {
      await pools.ordering.query(
        `INSERT INTO ordering_inventory_item_inputs (item_id, seller_account_id, catalog_catalog_item_id, product_id, total_quantity, updated_at, last_stream_version)
       VALUES ($1, $2, $3, $4, 10, now(), 1)`,
        [candidate.inventoryItemId, seller, candidate.catalogItemId, candidate.productId],
      );
    }
    if (inputs.includes("listing")) {
      await pools.ordering.query(
        `INSERT INTO ordering_market_listing_inputs
       (listing_id, seller_account_id, inventory_item_id, catalog_catalog_item_id, product_id, item_title,
        ship_from_code, ship_from_address, product_measure_snapshot, price_amount, price_currency_code,
        listing_stream_version, marketplace_sales_fee_unit_amount, seller_net_unit_amount, terms_resolved_at,
        quantity_cap, max_units_per_day, max_units_per_customer_account, status, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'Card', 'CHI', $6::jsonb, $7::jsonb, 150, 'USD', 1, 1, 149, now(), 10, 10, 10, 'active', now())`,
        [
          candidate.listingId,
          seller,
          candidate.inventoryItemId,
          candidate.catalogItemId,
          candidate.productId,
          JSON.stringify(shipFromAddress),
          JSON.stringify(productMeasureForCandidate(candidate)),
        ],
      );
    }
    return {
      offerId: `off_${suffix}`,
      buyerAccountId: String(context.audit.forAccountId),
      sellerAccountId: seller,
      listingId: candidate.listingId,
      inventoryItemId: candidate.inventoryItemId,
      listingVersion: 1,
      catalogItemId: candidate.catalogItemId,
      productId: candidate.productId,
      itemTitle: "Card",
      itemSubtitle: null,
      selectedOptions: [],
      productSummary: null,
      priceAmount: "150.00",
      priceCurrencyCode: "USD",
      marketplaceSalesFeePercentageBps: 0,
      marketplaceSalesFeeFixedAmount: "1.00",
      marketplaceSalesFeeCapAmount: null,
      marketplaceSalesFeeUnitAmount: "1.00",
      sellerNetUnitAmount: "149.00",
      shippingAllowancePercentageBps: 500,
      termsScheduleId: null,
      termsAgreementId: null,
      termsResolvedAt: "2026-09-01T00:00:00.000Z",
      feeQuoteFingerprint: "sha256:handoff-synthetic",
      listingEvidencePolicyId: null,
      listingEvidencePolicyVersion: null,
      listingEvidencePolicyHash: "sha256:handoff-synthetic",
      listingEvidenceSnapshot: {
        schemaVersion: 1,
        policyHash: "sha256:handoff-synthetic",
        snapshotHash: "sha256:handoff-synthetic",
        createdAt: "2026-09-01T00:00:00.000Z",
        evidence: [],
      },
      shippingDestinationSnapshot: shippingAddress,
      quantityRequested: 1,
      acceptedAt: "2026-09-01T00:00:00.000Z",
    };
  }

  async function currency(offer: Readonly<{ listingId: string }>, code: string) {
    await pools.ordering.query(
      "UPDATE ordering_market_listing_inputs SET price_currency_code = $2 WHERE listing_id = $1",
      [offer.listingId, code],
    );
  }

  async function stock(offer: Readonly<{ inventoryItemId: string }>, quantity: number) {
    await pools.ordering.query("UPDATE ordering_inventory_item_inputs SET total_quantity = $2 WHERE item_id = $1", [
      offer.inventoryItemId,
      quantity,
    ]);
  }

  async function cap(value: number) {
    await pools.ordering.query(
      `INSERT INTO ordering_seller_order_capacity_inputs (seller_account_id, max_open_orders, updated_at)
       VALUES ($1, $2, now()) ON CONFLICT (seller_account_id) DO UPDATE SET max_open_orders = EXCLUDED.max_open_orders`,
      [seller, value],
    );
  }

  async function filler(contextName: "marketplace" | "ordering", count: number, suffix: string) {
    if (count <= 0) return;
    await createPostgresEventStore({ pool: pools[contextName] }).appendToStream({
      streamId: `${contextName}.handoff-filler-${suffix}`,
      expectedVersion: "no_stream",
      context,
      events: Array.from({ length: count }, () => ({ eventType: `${contextName}.handoff-filler`, payload: {} })),
    });
  }

  async function head(contextName: "marketplace" | "ordering") {
    return Number(
      (
        await pools[contextName].query<{ position: string }>(
          "SELECT COALESCE(MAX(global_position), 0)::text AS position FROM event_store_events",
        )
      ).rows[0]!.position,
    );
  }

  async function accept(
    data: Awaited<ReturnType<typeof supply>> & { acceptanceBatchId?: string; acceptanceBatchSize?: number },
    relation: "above" | "equal",
  ) {
    // Position the next source acceptance against the next destination append, never edit a sequence.
    if (relation === "above")
      await filler(
        "marketplace",
        Math.max(0, (await head("ordering")) + 50 - (await head("marketplace"))),
        data.offerId,
      );
    else {
      const delta = (await head("marketplace")) - (await head("ordering"));
      if (delta > 0) await filler("ordering", delta, data.offerId);
      if (delta < 0) await filler("marketplace", -delta, data.offerId);
    }
    return runWithEventCommitMetadata(async () => {
      const events = await createPostgresEventStore({ pool: pools.marketplace }).appendToStream({
        streamId: `marketplace.offer-${data.offerId}`,
        expectedVersion: "no_stream",
        context,
        events: [{ eventType: "marketplace.offer.accepted", payload: data }],
      });
      recordCommittedEvents(events);
      return getEventCommitMetadata().sources;
    });
  }

  function read(app: Hono<OrderingApiEnv>, sources: readonly SourceCommitPosition[], routePath = "/account/sales") {
    return app.request(`/api/marketplace${routePath}`, {
      headers: {
        [CHASE_SETS_READ_AFTER_WRITE_HEADER]: encodeFreshWriteReceipt({ observedAtMs: Date.now(), sources }),
        [CHASE_SETS_READ_TARGET_CONTEXT_HEADER]: "ordering",
      },
    });
  }

  async function assertOrder(response: Response, reference: string, lineCount = 1) {
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.items).toHaveLength(1);
    expect(result.total).toBe(1);
    expect(result.items[0]).toMatchObject({ source_type: "offer-acceptance", source_reference_id: reference });
    const lines = await pools.ordering.query("SELECT order_id FROM ordering_order_line_pages WHERE order_id = $1", [
      result.items[0].order_id,
    ]);
    expect(lines.rows).toHaveLength(lineCount);
  }

  async function assertRelation(
    sources: readonly SourceCommitPosition[],
    relation: "above" | "equal",
    reference: string,
  ) {
    const output = await pools.ordering.query<{ position: string }>(
      "SELECT global_position::text AS position FROM event_store_events WHERE event_type = 'ordering.order.created' AND payload->>'sourceReferenceId' = $1",
      [reference],
    );
    expect(output.rows).toHaveLength(1);
    const sourcePosition = BigInt(
      sources.find((source) => source.sourceContextName === "marketplace")!.maxGlobalPosition,
    );
    const destinationPosition = BigInt(output.rows[0]!.position);
    if (relation === "above") expect(sourcePosition).toBeGreaterThan(destinationPosition);
    else expect(sourcePosition).toBe(destinationPosition);
  }

  for (const relation of ["above", "equal"] as const) {
    it.each(["held", "reaction poison", "projection poison", "unrelated poison", "compacted"])(
      `${relation}: %s refuses stale Sales and recovers on the same receipt`,
      async (control) => {
        let runtime = compose(control === "projection poison" || control === "unrelated poison");
        if (control === "unrelated poison") {
          const earlier = await supply("earlier");
          const earlierReceipt = await accept(earlier, relation);
          await runtime.reaction.runOnce();
          await runtime.projection.runOnce();
          expect((await runtime.projection.refreshStatus()).poisonEventCount).toBe(1);
          expect(earlierReceipt).toHaveLength(1);
          runtime = compose();
        }
        const offer = await supply("subject");
        if (control === "reaction poison") {
          await currency(offer, "CAD");
        }
        const receipt = await accept(offer, relation);
        await runtime.reaction.runOnce();
        if (control === "reaction poison") {
          const refused = await read(runtime.app, receipt);
          expect(refused.status).toBe(500);
          expect(await refused.json()).toMatchObject({
            error: { code: "internal_error", pending: [expect.objectContaining({ projectionName: reactionName })] },
          });
          await currency(offer, "USD");
          await runtime.reaction.retryBlockedStream(`marketplace.offer-${offer.offerId}`);
        }
        if (control === "projection poison") {
          await runtime.projection.runOnce();
          const refused = await read(runtime.app, receipt);
          expect(refused.status).toBe(500);
          expect(await refused.json()).toMatchObject({
            error: { code: "internal_error", pending: [expect.objectContaining({ projectionName })] },
          });
          const order = await pools.ordering.query<{ stream_id: string }>(
            "SELECT stream_id FROM event_store_events WHERE event_type = 'ordering.order.created'",
          );
          runtime = compose();
          await runtime.projection.retryBlockedStream(order.rows[0]!.stream_id);
        } else {
          const held = await read(runtime.app, receipt);
          expect(held.status).toBe(503);
          expect(await held.json()).toMatchObject({ error: { code: "projection_freshness_timeout" } });
          await runtime.projection.runOnce();
        }
        await assertRelation(receipt, relation, offer.offerId);
        await assertOrder(await read(runtime.app, receipt), offer.offerId);
        if (control === "compacted") {
          await compactSubscriptionApplicationLedger(
            pools.ordering,
            runtime.reaction.checkpointKey,
            globalPositionFromBigInt(BigInt(receipt[0]!.maxGlobalPosition) + 10_001n),
          );
          const removed = await pools.ordering.query(
            "SELECT event_id FROM event_subscription_applications WHERE projection_key = $1",
            [runtime.reaction.checkpointKey],
          );
          expect(removed.rows).toHaveLength(0);
          const unknown = await read(runtime.app, receipt);
          expect(unknown.status).toBe(503);
          expect(await unknown.json()).toMatchObject({ error: { code: "projection_freshness_timeout" } });
        }
      },
    );
  }

  it.each([
    { missingInput: "listing", readyInput: "inventory" },
    { missingInput: "inventory", readyInput: "listing" },
  ] as const)("waits for the $missingInput input before handing off to Sales", async ({ missingInput, readyInput }) => {
    const runtime = compose();
    const listSales = vi.spyOn(runtime.services.orders, "listSales");
    const suffix = `missing_${missingInput}`;
    const offer = await supply(suffix, [readyInput]);
    const receipt = await accept(offer, "above");
    const acceptedPosition = receipt[0]!.maxGlobalPosition;

    const wait = await runtime.reaction.runOnce().then(
      () => ({ transient: false }),
      (error: unknown) => ({
        transient: isTransientProjectionError(error),
        message: error instanceof Error ? error.message : undefined,
      }),
    );
    expect(wait).toEqual({
      transient: true,
      message: `Waiting for supply inputs for committed Listing ${offer.listingId}.`,
    });
    const status = await runtime.reaction.refreshStatus();
    expect(status).toMatchObject({ blockedStreamCount: 0, poisonEventCount: 0 });
    expect(BigInt(status.lastGlobalPosition)).toBeLessThan(BigInt(acceptedPosition));
    expect(
      (await pools.ordering.query("SELECT 1 FROM event_store_events WHERE event_type = 'ordering.order.created'")).rows,
    ).toEqual([]);
    expect(listSales).not.toHaveBeenCalled();

    await supply(suffix, [missingInput]);
    expect(await runtime.reaction.runOnce()).toMatchObject({ lastGlobalPosition: acceptedPosition });
    await runtime.projection.runOnce();
    await assertRelation(receipt, "above", offer.offerId);
    await assertOrder(await read(runtime.app, receipt), offer.offerId);
    expect(listSales).toHaveBeenCalledTimes(1);
  });

  it("fences buyer Purchases on acceptance and the durable Order's projection using the same receipt", async () => {
    const runtime = compose(false, String(context.audit.forAccountId));
    const offer = await supply("buyer_purchase");
    const receipt = await accept(offer, "above");
    // This fixture seeds supply rows directly; settle their source cursors before isolating the acceptance fence.
    for (const runner of runtime.supplyInputs) await runner.runOnce();
    const readPurchases = () => read(runtime.app, receipt, "/account/purchases");

    const pendingAcceptance = await readPurchases();
    expect(pendingAcceptance.status).toBe(503);
    expect(await pendingAcceptance.json()).toMatchObject({ error: { code: "projection_freshness_timeout" } });

    await runtime.reaction.runOnce();
    await assertRelation(receipt, "above", offer.offerId);
    expect((await pools.ordering.query("SELECT order_id FROM ordering_order_pages")).rows).toHaveLength(0);
    const pendingProjection = await readPurchases();
    expect(pendingProjection.status).toBe(503);
    expect(await pendingProjection.json()).toMatchObject({ error: { code: "projection_freshness_timeout" } });

    await runtime.projection.runOnce();
    await assertOrder(await readPurchases(), offer.offerId);
    await runtime.reaction.reset();
    await runtime.reaction.runOnce();
    await assertOrder(await readPurchases(), offer.offerId);
    await assertRelation(receipt, "above", offer.offerId);
  });

  it("records no output for the first batch member; merged receipt waits, then replay preserves one two-line Order", async () => {
    const runtime = compose();
    const batch = { acceptanceBatchId: "batch_subject", acceptanceBatchSize: 2 };
    const first = await accept({ ...(await supply("first")), ...batch }, "above");
    await runtime.reaction.runOnce();
    const record = await pools.ordering.query<{ output_global_positions: string[] | null }>(
      "SELECT output_global_positions FROM event_subscription_applications WHERE projection_key = $1",
      [runtime.reaction.checkpointKey],
    );
    expect(record.rows).toEqual([{ output_global_positions: [] }]);
    const firstRead = await read(runtime.app, first);
    expect(firstRead.status).toBe(200);
    expect(await firstRead.json()).toMatchObject({ items: [], total: 0 });
    const second = await accept({ ...(await supply("second")), ...batch }, "above");
    await runtime.reaction.runOnce();
    const merged = [
      {
        sourceContextName: "marketplace",
        maxGlobalPosition: second[0]!.maxGlobalPosition,
        eventIds: [...first[0]!.eventIds, ...second[0]!.eventIds],
      },
    ];
    expect((await read(runtime.app, merged)).status).toBe(503);
    await runtime.projection.runOnce();
    await assertOrder(await read(runtime.app, merged), batch.acceptanceBatchId, 2);
    await runtime.reaction.reset();
    await runtime.reaction.runOnce();
    await assertOrder(await read(runtime.app, merged), batch.acceptanceBatchId, 2);
  });

  // An accepted Offer is a binding sale: it gets its Order even when the seller is at their open order limit (#14358).
  describe("accepted Offers of a seller at their Order Capacity", () => {
    async function openOrders(count: number) {
      for (let index = 0; index < count; index++)
        await pools.ordering.query(
          "INSERT INTO ordering_seller_open_order_claims (order_id, seller_account_id) VALUES ($1, $2)",
          [`ord_open_${index}`, seller],
        );
    }

    async function createdOrders() {
      return (
        await pools.ordering.query<{ reference: string; buyer: string }>(
          "SELECT payload->>'sourceReferenceId' AS reference, payload->>'buyerAccountId' AS buyer FROM event_store_events WHERE event_type = 'ordering.order.created' ORDER BY global_position",
        )
      ).rows;
    }

    async function blockedReasons() {
      return (
        await pools.ordering.query<{ stream_id: string; error_message: string }>(
          "SELECT stream_id, error_message FROM event_projection_poison_events WHERE projection_name = $1 AND state = 'blocked' ORDER BY global_position",
          [reactionName],
        )
      ).rows;
    }

    it("orders each Offer and counts its Order as open, over the limit too", async () => {
      const runtime = compose();
      await cap(1);
      await openOrders(1);
      const first = await supply("at_limit");
      const second = await supply("over_limit");
      await accept(first, "above");
      await accept(second, "above");
      await runtime.reaction.runOnce();

      expect((await createdOrders()).map((order) => order.reference)).toEqual([first.offerId, second.offerId]);
      expect(await runtime.services.orders.getSellerOpenOrderCount(seller)).toBe(3);
      expect(await runtime.reaction.refreshStatus()).toMatchObject({ blockedStreamCount: 0, poisonEventCount: 0 });

      await runtime.reaction.reset();
      await runtime.projection.runOnce();
      await runtime.reaction.runOnce();
      expect(await createdOrders()).toHaveLength(2);
      expect(await runtime.services.orders.getSellerOpenOrderCount(seller)).toBe(3);
    });

    it.each(["single", "batch"] as const)("uses the places a %s acceptance reserved", async (kind) => {
      const runtime = compose();
      await cap(3);
      await openOrders(1);
      const batch = kind === "batch" ? { acceptanceBatchId: "batch_reserved", acceptanceBatchSize: 2 } : {};
      const offers = [
        { ...(await supply("reserved_first")), ...batch },
        { ...(await supply("reserved_second")), ...batch, buyerAccountId: "acc_handoff_other_buyer" },
      ];
      const admission = createOfferOrderAdmission(pools.ordering);
      for (const offer of offers) {
        await expect(
          admission.admit({
            attemptId: `attempt_${offer.offerId}`,
            sellerAccountId: seller,
            offers: [
              {
                ...offer,
                sourceId: batch.acceptanceBatchId ?? offer.offerId,
                sourceType: kind === "batch" ? "batch" : "offer",
                quantity: offer.quantityRequested,
              },
            ],
          }),
        ).resolves.toEqual({ status: "admitted" });
        await accept(offer, "above");
      }
      await runtime.reaction.runOnce();
      expect(await createdOrders()).toHaveLength(2);
      expect(await runtime.services.orders.getSellerOpenOrderCount(seller)).toBe(3);
      expect(
        (await pools.ordering.query<{ status: string }>("SELECT status FROM ordering_offer_order_admissions")).rows,
      ).toEqual([{ status: "used" }, { status: "used" }]);
    });

    it("orders a whole batch for two buyers with one place left", async () => {
      const runtime = compose();
      await cap(2);
      await openOrders(1);
      const batch = { acceptanceBatchId: "batch_two_buyers", acceptanceBatchSize: 2 };
      const first = { ...(await supply("batch_first")), ...batch };
      const second = { ...(await supply("batch_second")), ...batch, buyerAccountId: "acc_handoff_other_buyer" };
      await accept(first, "above");
      await accept(second, "above");
      await runtime.reaction.runOnce();

      const orders = await createdOrders();
      expect(orders.map((order) => order.reference)).toEqual([batch.acceptanceBatchId, batch.acceptanceBatchId]);
      expect(orders.map((order) => order.buyer).sort()).toEqual([first.buyerAccountId, second.buyerAccountId].sort());
      expect(await runtime.services.orders.getSellerOpenOrderCount(seller)).toBe(3);
      expect(await blockedReasons()).toEqual([]);
    });

    /** Refuses a row in the database, after everything the same run wrote before it. */
    async function failWhen(table: "event_store_events" | "ordering_seller_open_order_claims", condition: string) {
      await pools.ordering.query(`
        CREATE FUNCTION fail_test_order() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF ${condition} THEN RAISE EXCEPTION 'test-only refusal'; END IF;
          RETURN NEW;
        END $$`);
      await pools.ordering.query(
        `CREATE TRIGGER fail_test_order BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION fail_test_order()`,
      );
      return () => pools.ordering.query(`DROP TRIGGER fail_test_order ON ${table}`);
    }

    it.each([
      ["single", "its Order can't be written"],
      ["batch", "the second buyer's Order can't be written"],
      ["batch", "the second buyer is refused"],
    ] as const)("keeps nothing of a %s acceptance when %s, and orders all of it later", async (kind, failure) => {
      const runtime = compose();
      await cap(1);
      await openOrders(1);
      const blocks = failure === "the second buyer is refused";
      const otherBuyer = "acc_handoff_other_buyer";
      const batch = kind === "batch" ? { acceptanceBatchId: "batch_part_way", acceptanceBatchSize: 2 } : {};
      const offers = [
        ...(kind === "batch" ? [{ ...(await supply("part_way_first")), ...batch }] : []),
        { ...(await supply("part_way_last")), ...batch, buyerAccountId: otherBuyer },
      ];
      const allow = blocks
        ? await failWhen(
            "ordering_seller_open_order_claims",
            "(SELECT count(*) FROM ordering_seller_open_order_claims) >= 2",
          )
        : await failWhen(
            "event_store_events",
            `NEW.event_type = 'ordering.order.created' AND NEW.payload->>'buyerAccountId' = '${otherBuyer}'`,
          );
      for (const offer of offers) await accept(offer, "above");
      const streamId = `marketplace.offer-${offers.at(-1)!.offerId}`;
      const attempt = () =>
        blocks ? runtime.reaction.retryBlockedStream(streamId) : runtime.reaction.runOnce().then(() => undefined);

      if (blocks) await runtime.reaction.runOnce();
      for (let index = 0; index < 3; index++) {
        if (blocks) expect(await attempt()).toMatchObject({ state: "still-blocked" });
        else await expect(attempt()).rejects.toThrow("Failed to append events");
        expect(await createdOrders()).toEqual([]);
        expect(await runtime.services.orders.getSellerOpenOrderCount(seller)).toBe(1);
        expect(await blockedReasons()).toEqual(
          blocks ? [{ stream_id: streamId, error_message: "test-only refusal" }] : [],
        );
      }

      await allow();
      await attempt();
      expect((await createdOrders()).map((order) => order.buyer).sort()).toEqual(
        offers.map((offer) => offer.buyerAccountId).sort(),
      );
      expect(await runtime.services.orders.getSellerOpenOrderCount(seller)).toBe(1 + offers.length);
      expect(await runtime.reaction.refreshStatus()).toMatchObject({ blockedStreamCount: 0, poisonEventCount: 0 });
    });

    // The accepted Offer's input row commits with its Order, and neither a rebuild nor a database crash removes it.
    it.each(["single", "batch"] as const)(
      "orders a %s acceptance once when its group is rebuilt before the order page shows its order",
      async (kind) => {
        const runtime = compose();
        const offer = {
          ...(await supply("rebuilt")),
          ...(kind === "batch" ? { acceptanceBatchId: "batch_rebuilt", acceptanceBatchSize: 1 } : {}),
        };
        await accept(offer, "above");
        await runtime.reaction.runOnce();
        expect((await pools.ordering.query("SELECT order_id FROM ordering_order_pages")).rows).toEqual([]);
        await resetProjectionGroup(runtime.reactionGroup);
        await runtime.reaction.runOnce();
        expect(await createdOrders()).toHaveLength(1);
        expect(
          (
            await pools.ordering.query(
              "SELECT relpersistence::text AS persistence FROM pg_class WHERE oid = 'ordering_offer_acceptance_inputs'::regclass",
            )
          ).rows,
        ).toEqual([{ persistence: "p" }]);
      },
    );

    it.each(["single", "batch"] as const)(
      "orders a %s stream an earlier release blocked at the limit, once it is retried",
      async (kind) => {
        await cap(1);
        await openOrders(1);
        const offer = {
          ...(await supply("blocked_before")),
          ...(kind === "batch" ? { acceptanceBatchId: "batch_blocked_before", acceptanceBatchSize: 1 } : {}),
        };
        const refusal =
          kind === "batch"
            ? "Seller has reached their Order Capacity limit."
            : `Committed Listing ${offer.listingId} is not available in Ordering.`;
        const earlier = compose();
        vi.spyOn(
          earlier.services.orders,
          kind === "batch" ? "createOrdersFromAcceptedOfferBatch" : "createOrdersFromAcceptedOffer",
        ).mockRejectedValue(new Error(refusal));
        await accept(offer, "above");
        await earlier.reaction.runOnce();
        const streamId = `marketplace.offer-${offer.offerId}`;
        expect(await blockedReasons()).toEqual([{ stream_id: streamId, error_message: refusal }]);

        const runtime = compose();
        await runtime.reaction.runOnce();
        expect(await createdOrders()).toEqual([]);
        expect(await runtime.reaction.retryBlockedStream(streamId)).toMatchObject({
          state: "resolved",
          appliedEvents: 1,
        });
        expect(await createdOrders()).toHaveLength(1);
        expect(await runtime.services.orders.getSellerOpenOrderCount(seller)).toBe(2);
        expect(await runtime.reaction.refreshStatus()).toMatchObject({ blockedStreamCount: 0, poisonEventCount: 0 });
        expect(await runtime.reaction.retryBlockedStream(streamId)).toMatchObject({ state: "already-resolved" });
        expect(await createdOrders()).toHaveLength(1);
      },
    );

    // These hide a Listing from new buyers only. The sale was accepted before Ordering saw them.
    it.each([
      ["a suspended seller", "UPDATE ordering_account_pages SET status = 'suspended' WHERE account_id = $1"],
      ["a closed seller", "UPDATE ordering_account_pages SET status = 'closed' WHERE account_id = $1"],
      [
        "an away seller",
        "UPDATE ordering_market_listing_inputs SET seller_listing_availability_status = 'unavailable' WHERE seller_account_id = $1",
      ],
      ["a paused Listing", "UPDATE ordering_market_listing_inputs SET status = 'paused' WHERE seller_account_id = $1"],
    ])("still orders the Offer of %s", async (_name, hide) => {
      const runtime = compose();
      await cap(1);
      await openOrders(1);
      const offer = await supply("hidden");
      await pools.ordering.query(
        "INSERT INTO ordering_account_pages (account_id, display_name, status) VALUES ($1, 'Seller', 'active')",
        [seller],
      );
      await pools.ordering.query(hide, [seller]);
      await accept(offer, "above");
      await runtime.reaction.runOnce();
      expect((await createdOrders()).map((order) => order.reference)).toEqual([offer.offerId]);
    });

    // The seller accepted, so neither the typed quantity nor the stock Ordering sees keeps the Offer from its order.
    // Inventory answers for the stock, and an order it can't reserve ends without the batch's other Offers.
    it.each(["single", "batch"] as const)("orders a %s acceptance whose stock is gone", async (kind) => {
      const runtime = compose();
      const batch = kind === "batch" ? { acceptanceBatchId: "batch_gone", acceptanceBatchSize: 4 } : {};
      const names = kind === "batch" ? ["first", "gone", "last", "held"] : ["gone"];
      const offers = await Promise.all(names.map(async (name) => ({ ...(await supply(name)), ...batch })));
      await stock({ inventoryItemId: "inv_gone" }, 0);
      await pools.ordering.query(
        "UPDATE ordering_market_listing_inputs SET quantity_cap = 0, status = 'paused' WHERE listing_id = 'lst_gone'",
      );
      await pools.ordering.query(
        `INSERT INTO ordering_inventory_hold_inputs (hold_id, item_id, seller_account_id, quantity, status, updated_at, last_stream_version)
         VALUES ('hld_other', 'inv_held', $1, 10, 'active', now(), 1)`,
        [seller],
      );
      for (const offer of offers) await accept(offer, "above");
      await runtime.reaction.runOnce();

      expect(await blockedReasons()).toEqual([]);
      const orders = (
        await pools.ordering.query<{ id: string; listings: string; reservation: string }>(
          `SELECT payload->>'orderId' AS id, payload->'reservationRequests'->0->>'reservationRequestId' AS reservation,
                  (SELECT string_agg(line->>'listingId', ' ' ORDER BY line->>'listingId')
                   FROM jsonb_array_elements(payload->'lines') AS line) AS listings
           FROM event_store_events WHERE event_type = 'ordering.order.created'`,
        )
      ).rows;
      expect(orders.map((order) => order.listings).sort()).toEqual(
        kind === "batch" ? ["lst_first lst_last", "lst_gone", "lst_held"] : ["lst_gone"],
      );
      const gone = orders.find((order) => order.listings === "lst_gone")!;
      await runtime.services.orders.commandHandler({
        streamId: `ordering.order-${gone.id}`,
        command: {
          type: "RecordReservationRejected",
          reservationRequestId: gone.reservation as never,
          rejectedAt: "2026-09-01T00:00:00.000Z",
          reason: "inventory-unavailable",
        },
        context,
      });
      await runtime.projection.runOnce();
      expect(
        (await pools.ordering.query("SELECT order_id FROM ordering_order_pages WHERE status = 'cancelled'")).rows,
      ).toEqual([{ order_id: gone.id }]);
      await runtime.reaction.reset();
      await runtime.reaction.runOnce();
      expect(await createdOrders()).toHaveLength(orders.length);
    });

    it.each([
      [
        "is not priced in US dollars",
        "UPDATE ordering_market_listing_inputs SET price_currency_code = 'CAD' WHERE listing_id = $1",
        "listingId",
      ],
      [
        "has no fee terms in Ordering",
        "UPDATE ordering_market_listing_inputs SET terms_resolved_at = NULL WHERE listing_id = $1",
        "listingId",
      ],
      [
        "no longer has enough reservable supply",
        "UPDATE ordering_market_listing_inputs SET max_units_per_order = 1 WHERE listing_id = $1",
        "listingId",
      ],
    ] as const)("refuses an Offer whose Listing %s, and says so", async (reason, change, key) => {
      const runtime = compose();
      await cap(1);
      await openOrders(1);
      const offer = { ...(await supply("refused")), quantityRequested: 2 };
      await pools.ordering.query(change, [offer[key]]);
      await accept(offer, "above");
      await runtime.reaction.runOnce();
      expect(await createdOrders()).toEqual([]);
      expect(await runtime.services.orders.getSellerOpenOrderCount(seller)).toBe(1);
      expect(await blockedReasons()).toEqual([
        {
          stream_id: `marketplace.offer-${offer.offerId}`,
          error_message: `Committed Listing ${offer.listingId} ${reason}.`,
        },
      ]);
    });
  });
});
