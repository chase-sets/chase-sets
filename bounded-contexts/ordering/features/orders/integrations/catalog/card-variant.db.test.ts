import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildEventSubscriptionsFromManifest } from "@chase-sets/bounded-context-module";
import { bootstrapContextDatabase, createSubscriptionRunner } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { catalogSeedIds } from "@chase-sets/catalog-seed/ids";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { contextManifest, module as orderingModule } from "../../../../index";
import {
  context,
  createCheckpointStore,
  createOrderingOrderRuntimeForTest,
  productMeasureForCandidate,
  shipFromAddress,
  shippingAddress,
} from "../../api/runtime-test-harness";
import { buildOrderingOrderProjectionHandlers } from "../../read-model/projection";
import { getPurchase, getSale } from "../../read-model/queries";
import { buildOrderingCatalogCardVariantProjectionHandlers, getCardVariants } from "./card-variant";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
const describeDb = databaseUrl ? describe : describe.skip;
const buyer = context.audit.forAccountId;
const seller = "acc_seller" as AccountId;
const { pokemonCardSingle, pokemonSealedProduct } = catalogSeedIds.blueprints;
const { cardVariant, rarity, sealedProductForm } = catalogSeedIds.fields;

const blueprint = (blueprintId: string) => ["blueprint-assigned", { blueprintId }] as const;
const variant = (value: string) => ["field-value-set", { fieldId: cardVariant, value }] as const;
const form = (value: string) => ["field-value-set", { fieldId: sealedProductForm, value }] as const;

describeDb("which printing of a card was sold", () => {
  let pools: Readonly<Record<"catalog" | "ordering", PgTransactionalPool>>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseUrl!, ["catalog", "ordering"], "ordering_card_variant");
    await ensureMultiContextTestDatabases(databaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase({ contextName: "catalog", schemaSql: "" }, pools.catalog);
    await bootstrapContextDatabase(orderingModule, pools.ordering);
    await pools.ordering.query(
      "INSERT INTO ordering_account_pages (account_id, display_name, status) VALUES ($1, 'Seller', 'active')",
      [seller],
    );
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  async function catalog(catalogItemId: string, ...events: readonly (readonly [string, JsonObject])[]) {
    const store = createPostgresEventStore({ pool: pools.catalog });
    const streamId = `catalog.item-${catalogItemId}`;
    await store.appendToStream({
      streamId,
      expectedVersion: (await store.readStream({ streamId })).length,
      context,
      events: events.map(([type, payload]) => ({ eventType: `catalog.catalog-item.${type}`, payload })),
    });
  }

  function mirror() {
    const name = "ordering-catalog-card-variant-projection";
    const [subscription] = buildEventSubscriptionsFromManifest({
      contextName: "ordering",
      manifest: {
        ...contextManifest,
        eventSubscriptions: contextManifest.eventSubscriptions.filter((entry) => entry.projectionName === name),
      } as unknown as Parameters<typeof buildEventSubscriptionsFromManifest>[0]["manifest"],
      handlers: { [`catalog.${name}`]: () => buildOrderingCatalogCardVariantProjectionHandlers(pools.ordering) },
    });
    return createSubscriptionRunner("ordering", pools.ordering, pools.catalog, subscription!);
  }

  async function catchUp(runner = mirror()) {
    while ((await runner.runOnce()).processed > 0) {
      // Every stored event.
    }
    expect(await runner.refreshStatus()).toMatchObject({ blockedStreamCount: 0, poisonEventCount: 0, lastError: null });
  }

  const known = async (...items: readonly string[]) => Object.fromEntries(await getCardVariants(pools.ordering, items));

  async function stock(...items: readonly string[]) {
    for (const item of items) {
      const catalogItemId = `cat_${item}`;
      const productId = `${catalogItemId}::`;
      await pools.ordering.query(
        `INSERT INTO ordering_inventory_item_inputs
           (item_id, seller_account_id, catalog_catalog_item_id, product_id, total_quantity, updated_at, last_stream_version)
         VALUES ($1, $2, $3, $4, 5, now(), 1)`,
        [`inv_${item}`, seller, catalogItemId, productId],
      );
      await pools.ordering.query(
        `INSERT INTO ordering_market_listing_inputs
           (listing_id, seller_account_id, inventory_item_id, catalog_catalog_item_id, product_id, item_title,
            ship_from_code, ship_from_address, product_measure_snapshot, price_amount, price_currency_code,
            listing_stream_version, marketplace_sales_fee_unit_amount, seller_net_unit_amount, terms_resolved_at,
            quantity_cap, fee_locks, status, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'Card', 'AUS', $6::jsonb, $7::jsonb, 150, 'USD', 1, 1, 149, now(), 5, '[]'::jsonb,
            'active', now())`,
        [
          `lst_${item}`,
          seller,
          `inv_${item}`,
          catalogItemId,
          productId,
          JSON.stringify(shipFromAddress),
          JSON.stringify(productMeasureForCandidate({ catalogItemId, productId } as never)),
        ],
      );
    }
  }

  /** Buys one of each item, projects the order as the worker does, and returns its id. */
  async function buy(sourceType: "cart-checkout" | "buy-now", ...items: readonly string[]) {
    const orders = createOrderingOrderRuntimeForTest({
      db: pools.ordering,
      eventStore: createPostgresEventStore({ pool: pools.ordering }),
      checkpointStore: createCheckpointStore(),
      shippingQuotePolicy: {
        quote: () => ({ shippingOption: "standard", baseAmount: "4.99", discountAmount: "0.00", chargeAmount: "4.99" }),
      },
    });
    const { orderIds } = await orders.createOrdersFromCheckout(
      {
        buyerAccountId: buyer,
        checkoutSessionId: `chk_${items.join("_")}`,
        sourceType,
        shippingOption: "standard",
        shippingAddress,
        lines: items.map((item) => ({
          listingId: null,
          cartLineId: `cli_${item}`,
          catalogItemId: `cat_${item}`,
          productId: `cat_${item}::`,
          itemTitle: "Card",
          itemSubtitle: null,
          selectedOptions: [],
          productSummary: null,
          quantity: 1,
          fulfillmentMode: "optimize",
          lockedListingId: null,
        })),
      },
      context,
    );
    expect(orderIds).toHaveLength(1);
    await project();
    return orderIds[0]!;
  }

  async function created() {
    const { rows } = await pools.ordering.query<{
      stream_id: string;
      payload: { orderId: string; lines: Record<string, unknown>[] };
    }>(
      "SELECT stream_id, payload FROM event_store_events WHERE event_type = 'ordering.order.created' ORDER BY global_position",
    );
    return rows;
  }

  async function project() {
    const handler = buildOrderingOrderProjectionHandlers(pools.ordering)["ordering.order.created"]!;
    for (const { stream_id: streamId, payload } of await created()) {
      await handler(
        buildTransportEvent("ordering.order.created", payload, {
          id: `evt_${payload.orderId}`,
          streamId,
          tenantId: context.tenantId,
          audit: context.audit,
          timing: { occurredAt: "2026-12-28T00:00:00.000Z", recordedAt: "2026-12-28T00:00:00.000Z" },
        }),
      );
    }
  }

  async function shown(orderId: string) {
    const [purchase, sale] = await Promise.all([
      getPurchase(pools.ordering, orderId, buyer),
      getSale(pools.ordering, orderId, seller),
    ]);
    const lines = (order: typeof purchase | typeof sale) =>
      Object.fromEntries(order!.lines.map((line) => [line.catalog_catalog_item_id, line.card_variant]));
    expect(lines(sale)).toEqual(lines(purchase));
    return lines(purchase);
  }

  it("keeps Catalog's own words for a card, whatever order its facts arrive in", async () => {
    await catalog("cat_foil", variant("Parallel Set - Reverse Foil"), blueprint(pokemonCardSingle));
    await catalog("cat_plain", blueprint(pokemonCardSingle), variant("Standard Set"));
    await catalog("cat_box", blueprint(pokemonSealedProduct), form("booster-box"));
    await catalog("cat_other", blueprint(pokemonCardSingle), ["field-value-set", { fieldId: rarity, value: "Rare" }]);
    await catalog("cat_unassigned", variant("Foil"));
    const all = ["cat_foil", "cat_plain", "cat_box", "cat_other", "cat_unassigned", "cat_unknown"];
    expect(await known(...all)).toEqual({});

    const runner = mirror();
    await catchUp(runner);
    const expected = { cat_foil: "Parallel Set - Reverse Foil", cat_plain: "Standard Set", cat_unassigned: "Foil" };
    expect(await known(...all)).toEqual(expected);
    await runner.reset();
    await catchUp(runner);
    expect(await known(...all)).toEqual(expected);

    await catalog("cat_foil", variant("Standard Set Foil"));
    await catalog("cat_plain", ["field-value-cleared", { fieldId: cardVariant }]);
    await catalog("cat_foil", ["field-value-cleared", { fieldId: rarity }]);
    await catchUp(runner);
    expect(await known(...all)).toEqual({ cat_foil: "Standard Set Foil", cat_unassigned: "Foil" });
  });

  it("keeps the printing of a card from a game no code names", async () => {
    await catalog("cat_card", blueprint("bpr_another_game_card"), variant("Foil"));
    await catchUp();
    expect(await known("cat_card")).toEqual({ cat_card: "Foil" });
  });

  it.each(["cart-checkout", "buy-now"] as const)(
    "shows buyer and seller the printing as it was sold, whatever Catalog says later (%s)",
    async (sourceType) => {
      await stock("foil", "box", "late");
      await catalog("cat_foil", blueprint(pokemonCardSingle), variant("Foil"));
      await catalog("cat_box", blueprint(pokemonSealedProduct), form("booster-box"));
      await catchUp();
      // Catalog knows this one, but Ordering hasn't heard yet. The order goes ahead without it.
      await catalog("cat_late", blueprint(pokemonCardSingle), variant("Standard Set"));

      const orderId = await buy(sourceType, "foil", "box", "late");
      const sold = { cat_foil: "Foil", cat_box: null, cat_late: null };
      expect(await shown(orderId)).toEqual(sold);
      const [order] = await created();
      expect(order!.payload.lines.map((line) => [line.catalogItemId, "cardVariant" in line])).toEqual([
        ["cat_foil", true],
        ["cat_box", false],
        ["cat_late", false],
      ]);

      await catalog("cat_foil", variant("Standard Set"));
      await catchUp();
      await project();
      expect(await shown(orderId)).toEqual(sold);
    },
  );
});
