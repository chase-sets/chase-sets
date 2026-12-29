import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as fulfillmentModule } from "../../../index";
import { buildFulfillmentOrderProjectionHandlers } from "../integrations/source/source-projection";
import { resolveOperatorReturnShipmentForIntake } from "../../return-shipments/read-model/queries";
import { getBuyerShipment, getSellerShipment, listSellerPackingSlips } from "./queries";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
const describeDb = databaseUrl ? describe : describe.skip;

describeDb("the printing on a shipment's lines", () => {
  let pool: PgTransactionalPool;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseUrl!, ["fulfillment"], "fulfillment_card_variant");
    await ensureMultiContextTestDatabases(databaseUrl!, urls);
    pool = createMultiContextTestPools(urls).fulfillment;
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas({ fulfillment: pool });
    await bootstrapContextDatabase(fulfillmentModule, pool);
  });
  afterAll(async () => {
    if (pool) await closeMultiContextTestPools({ fulfillment: pool });
  });

  const line = (id: string, more: Record<string, unknown> = {}) => ({
    lineId: `oli_${id}`,
    catalogItemId: `cat_${id}`,
    productId: `cat_${id}::`,
    itemTitle: "Card",
    itemSubtitle: null,
    productSummary: null,
    quantity: 1,
    ...more,
  });

  async function order(lines: readonly ReturnType<typeof line>[]) {
    await buildFulfillmentOrderProjectionHandlers(pool)["ordering.order.created"]!(
      buildTransportEvent(
        "ordering.order.created",
        {
          orderId: "ord_1",
          buyerAccountId: "acc_buyer",
          sellerAccountId: "acc_seller",
          shippingOption: "standard",
          shippingDestinationSnapshot: {},
          shippingOriginSnapshot: {},
          lines,
        },
        {
          id: "evt_1",
          streamId: "ordering.order-ord_1",
          tenantId: "tnt_1",
          audit: { performedByUserId: "usr_1", forAccountId: "acc_buyer" },
          timing: { occurredAt: "2026-12-28T00:00:00.000Z", recordedAt: "2026-12-28T00:00:00.000Z" },
        },
      ),
    );
  }

  it("comes from the order, and is null for an order placed without one and a line of no order", async () => {
    await order([line("foil", { cardVariant: "Parallel Set - Reverse Foil" }), line("old")]);
    await pool.query(
      `INSERT INTO fulfillment_shipment_pages (
         shipment_id, tenant_id, order_id, buyer_account_id, seller_account_id, shipping_option,
         display_reference, status, package_status, created_at, updated_at
       ) VALUES ('shp_1', 'tnt_1', 'ord_1', 'acc_buyer', 'acc_seller', 'standard', 'SHP-1', 'packing', 'packing',
                 now(), now()),
                ('shp_2', 'tnt_1', 'ord_2', 'acc_buyer', 'acc_seller', 'standard', 'SHP-2', 'packing', 'packing',
                 now(), now())`,
    );
    await pool.query(
      `INSERT INTO fulfillment_shipment_line_pages (
         shipment_id, line_id, line_index, order_line_id, catalog_catalog_item_id, product_id, item_title, quantity
       ) VALUES ('shp_1', 'spl_1', 0, 'oli_foil', 'cat_foil', 'cat_foil::', 'Card', 1),
                ('shp_1', 'spl_2', 1, 'oli_old', 'cat_old', 'cat_old::', 'Card', 1),
                ('shp_2', 'spl_3', 0, 'oli_foil', 'cat_foil', 'cat_foil::', 'Card', 1)`,
    );

    const printings = (shipment: Readonly<{ lines: readonly { card_variant: string | null }[] }> | null | undefined) =>
      shipment?.lines.map((shown) => shown.card_variant);
    const sold = ["Parallel Set - Reverse Foil", null];
    expect(printings(await getSellerShipment(pool, "shp_1", "acc_seller"))).toEqual(sold);
    expect(printings(await getBuyerShipment(pool, "shp_1", "acc_buyer"))).toEqual(sold);
    expect(printings(await getSellerShipment(pool, "shp_2", "acc_seller"))).toEqual([null]);
    const slips = await listSellerPackingSlips(pool, { sellerAccountId: "acc_seller", shipmentIds: ["shp_1"] });
    expect(JSON.stringify(slips)).toContain("Parallel Set - Reverse Foil");

    // The same lines sent back: the station names the printing each was sold as, and only the lines returned.
    const expected = async (orderId: string, shipmentId: string, orderLineIds: readonly string[]) => {
      await pool.query("DELETE FROM fulfillment_return_shipment_operator_pages");
      await pool.query(
        `INSERT INTO fulfillment_return_shipment_operator_pages (
           return_shipment_id, remedy_id, support_request_id, order_id, outbound_shipment_id, affected_order_line_ids,
           return_directive, status, facility_id, facility_config_version, selection_policy_version, label_status,
           cost_payer, ship_by_deadline_at, return_by_deadline_at, policy_version, idempotency_key, requested_at,
           updated_at
         ) VALUES ('rsh_1', 'rmd_1', 'sup_1', $1, $2, $3::jsonb, 'return-to-facility', 'delivered', 'fac_1', 'v1', 'v1',
                   'purchased', 'platform', now(), now(), 'v1', 'key_1', now(), now())`,
        [orderId, shipmentId, JSON.stringify(orderLineIds)],
      );
      const found = await resolveOperatorReturnShipmentForIntake(pool, "rsh_1", "fac_1");
      return found.outcome === "resolved"
        ? found.shipment.expected_items?.map((item) => [item.line_id, item.card_variant, item.quantity])
        : found.outcome;
    };
    expect(await expected("ord_1", "shp_1", ["oli_old", "oli_foil"])).toEqual([
      ["spl_1", "Parallel Set - Reverse Foil", 1],
      ["spl_2", null, 1],
    ]);
    expect(await expected("ord_1", "shp_1", ["oli_old"])).toEqual([["spl_2", null, 1]]);
    expect(await expected("ord_2", "shp_2", ["oli_foil"])).toEqual([["spl_3", null, 1]]);
  });
});
