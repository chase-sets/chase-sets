import type { Subject } from "./bench";
import { carrierKey } from "./carrier";
import { seedConnections } from "./channels-fixtures";
import { seedFulfillment } from "./fulfillment-fixtures";
import { composeTypeScriptApi } from "./hosts";
import { fileTables } from "./inventory-files";
import { insert } from "./callers";
import { seedTables } from "./marketplace-fixtures";
import { seedOffers } from "./marketplace-offers";
import { seedRepricing } from "./pricing-fixtures";
import { seedPayouts } from "./settlement-fixtures";

/** The route of Marketplace that tells a seller what waits for them, under its own name in the native host. */
export const sellerDesk: Subject = {
  context: "marketplace",
  mount: "seller-desk",
  others: ["catalog", "channels", "fulfillment", "inventory", "ordering", "payments", "pricing", "settlement"],
  grants: {
    marketplace: [
      `SELECT ON marketplace_offer_pages, marketplace_listing_pages, marketplace_account_pages,
        marketplace_offer_seller_declines`,
      // How far its projections are, for a read after a write.
      `SELECT ON event_projection_blocked_streams, event_projection_poison_events, event_projection_recovery_markers,
        event_subscription_applications, event_subscription_checkpoints`,
    ],
    fulfillment: [
      `SELECT ON fulfillment_shipment_pages, fulfillment_shipment_line_pages, fulfillment_shipment_conflict_pages,
        fulfillment_order_source_lines, fulfillment_account_pages, fulfillment_payment_fraud_review_holds,
        fulfillment_payment_dispute_holds`,
      `SELECT ON fulfillment_channel_fulfillment_record_tenant_resolutions, event_store_events, event_store_streams`,
      // The place of a combined order in a package is closed with the package's purchase.
      "SELECT, UPDATE ON fulfillment_postage_label_operations",
    ],
    channels: [
      "SELECT ON channel_fulfillment_orders, channels_connection_facts, channel_order_lines, channels_ebay_order_lines",
      "SELECT (connection_id, account_id, provider_key, status) ON channel_connections",
      `SELECT ON channel_connection_health, channel_connection_attention, channel_order_attention,
        channel_reconciliation_state, channel_reconciliation_items, channel_drift_decisions,
        channel_outbound_operations, channel_sync_runs, channels_manual_sync_clamp_status`,
      `SELECT ON channels_channel_listing_links, channels_ebay_listing_looks, channels_ebay_sale_links,
        channel_live_export_operations, channel_order_pull_operations, channels_listing_publication_facts`,
    ],
    catalog: [
      `SELECT ON catalog_items, catalog_resolved_product_measures, catalog_dimensions, catalog_dimension_options,
        catalog_external_product_references, catalog_external_catalog_item_references, catalog_source_observations,
        catalog_reference_records, catalog_reference_record_aliases`,
    ],
    inventory: [
      `SELECT ON inventory_channel_sku_links, inventory_storage_locations, inventory_import_batches,
        inventory_import_batch_rows, inventory_import_connector_shadows`,
    ],
    pricing: [
      `SELECT ON platform_policy_documents, pricing_repricing_listing_outcomes, pricing_repricing_policies,
        pricing_repricing_policy_listing_pauses, event_store_events`,
    ],
    // The host has to know where it is, and this route reads nothing there.
    ordering: [],
    settlement: ["SELECT ON settlement_payout_pages, settlement_provider_operations, settlement_ledger_entry_pages"],
  },
  // A label counts only where it was bought with the account the host has.
  carrier: "production",
  seed: async (urls) => {
    const { callers, secrets } = await seedFulfillment(urls);
    const api = composeTypeScriptApi(urls);
    try {
      const { channels, inventory, marketplace, pricing, settlement } = api.pools;
      await seedConnections(channels);
      const files = ["inventory_import_batches", "inventory_import_batch_rows", "inventory_import_connector_shadows"];
      for (const [table, rows] of fileTables)
        if (files.includes(table)) for (const row of rows) await insert(inventory, table, row);
      await seedPayouts(settlement);
      await seedRepricing(pricing);
      await seedTables(marketplace);
      await seedOffers(marketplace);
    } finally {
      await api.close();
    }
    return { callers, secrets: [...secrets, carrierKey] };
  },
};
