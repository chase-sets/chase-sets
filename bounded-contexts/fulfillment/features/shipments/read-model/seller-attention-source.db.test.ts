import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { aggregateSellerAttentionQueue, isSellerAttentionItem } from "@chase-sets/seller-attention-queue";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as fulfillmentModule } from "../../../index";
import { buildFulfillmentCommandCenter } from "./command-center";
import { listSellerCommandCenterShipments } from "./queries";
import { createShipByAttentionSourceFromReadModel } from "./seller-attention-source";

const adminDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!adminDatabaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = adminDatabaseUrl ? describe : describe.skip;

describeDb("Fulfillment's Seller Desk ship-by source against PostgreSQL", () => {
  let pool: PgTransactionalPool;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(adminDatabaseUrl!, ["fulfillment"], "fulfillment_attention_text");
    await ensureMultiContextTestDatabases(adminDatabaseUrl!, urls);
    pool = createMultiContextTestPools(urls).fulfillment;
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas({ fulfillment: pool });
    await bootstrapContextDatabase(fulfillmentModule, pool);
    await pool.query(
      `INSERT INTO fulfillment_shipment_pages (
         shipment_id, tenant_id, order_id, buyer_account_id, seller_account_id, shipping_option,
         display_reference, status, package_status, created_at, updated_at
       ) VALUES ('shp_attention', 'tnt_1', 'ord_attention', 'acc_buyer', 'acc_seller', 'standard',
                 'SHP-ATTENTION', 'awaiting-package', 'pending',
                 '2026-07-13T00:00:00.123456Z', '2026-07-13T00:05:00.000Z')`,
    );
  });
  afterAll(async () => closeMultiContextTestPools({ fulfillment: pool }));

  it("reads a shipment the driver would hand back as a Date as ISO text, so the Desk keeps it", async () => {
    const plain = await pool.query<{ created_at: unknown }>(
      "SELECT created_at FROM fulfillment_shipment_pages WHERE shipment_id = 'shp_attention'",
    );
    expect(plain.rows[0]?.created_at).toBeInstanceOf(Date);

    const source = createShipByAttentionSourceFromReadModel(pool);
    const context = { accountId: "acc_seller", now: "2026-07-14T12:00:00.000Z" };
    const items = await source.load(context);
    expect(items).toHaveLength(1);
    expect(items[0]?.observedAt).toBe("2026-07-13T00:00:00.123Z");
    expect(isSellerAttentionItem(items[0], "fulfillment-ship-by")).toBe(true);

    const queue = await aggregateSellerAttentionQueue([source], context);
    expect(queue.sources).toEqual([{ id: "fulfillment-ship-by", status: "available", itemCount: 1 }]);
    expect(queue.items.map((item) => item.id)).toEqual(["fulfillment-ship-by:shp_attention"]);
  });

  it("names each shipment's first line with its printing and counts its lines, and still reads one without lines", async () => {
    await pool.query(
      `INSERT INTO fulfillment_shipment_pages (
         shipment_id, tenant_id, order_id, buyer_account_id, seller_account_id, shipping_option,
         display_reference, status, package_status, created_at, updated_at
       ) VALUES ('shp_older', 'tnt_1', 'ord_older', 'acc_buyer', 'acc_seller', 'standard',
                 'SHP-OLDER', 'packing', 'packing', '2026-07-12T00:00:00.000Z', '2026-07-14T00:00:00.000Z'),
                ('shp_other', 'tnt_1', 'ord_other', 'acc_buyer', 'acc_other', 'standard',
                 'SHP-OTHER', 'packing', 'packing', '2026-07-11T00:00:00.000Z', '2026-07-11T00:00:00.000Z')`,
    );
    // The line ids sort the other way, so only line_index gives this order.
    await pool.query(
      `INSERT INTO fulfillment_shipment_line_pages (
         shipment_id, line_id, line_index, order_line_id, catalog_catalog_item_id, product_id, item_title, quantity
       ) VALUES ('shp_older', 'spl_a', 1, 'oli_a', 'cat_a', 'cat_a::', 'Pikachu', 2),
                ('shp_older', 'spl_b', 0, 'oli_b', 'cat_b', 'cat_b::', 'Charizard ex', 1),
                ('shp_other', 'spl_c', 0, 'oli_c', 'cat_c', 'cat_c::', 'Another seller''s card', 1)`,
    );

    await pool.query(
      `INSERT INTO fulfillment_order_sources (
         order_id, buyer_account_id, seller_account_id, shipping_option, status, created_at, updated_at
       ) VALUES ('ord_older', 'acc_buyer', 'acc_seller', 'standard', 'paid', now(), now())`,
    );
    await pool.query(
      `INSERT INTO fulfillment_order_source_lines (
         order_id, line_id, line_index, catalog_catalog_item_id, product_id, item_title, card_variant, quantity
       ) VALUES ('ord_older', 'oli_a', 1, 'cat_a', 'cat_a::', 'Pikachu', 'Reverse Holofoil', 2),
                ('ord_older', 'oli_b', 0, 'cat_b', 'cat_b::', 'Charizard ex', 'Holofoil', 1)`,
    );

    const center = buildFulfillmentCommandCenter(
      await listSellerCommandCenterShipments(pool, { sellerAccountId: "acc_seller" }),
    );
    expect(center.queue).toEqual([
      expect.objectContaining({
        shipmentId: "shp_older",
        firstItemTitle: "Charizard ex",
        firstItemCardVariant: "Holofoil",
        lineCount: 2,
        totalQuantity: 3,
        observedAt: "2026-07-12T00:00:00.000Z",
      }),
      expect.objectContaining({
        shipmentId: "shp_attention",
        firstItemTitle: null,
        firstItemCardVariant: null,
        lineCount: 0,
        totalQuantity: 0,
      }),
    ]);

    // An order placed before printings were kept has none, though a later line of it does.
    await pool.query("UPDATE fulfillment_order_source_lines SET card_variant = NULL WHERE line_id = 'oli_b'");
    const [older] = await listSellerCommandCenterShipments(pool, { sellerAccountId: "acc_seller" });
    expect(older).toMatchObject({ first_item_title: "Charizard ex", first_item_card_variant: null, line_count: 2 });
  });
});
