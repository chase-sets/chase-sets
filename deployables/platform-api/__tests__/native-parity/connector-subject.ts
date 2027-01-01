import type { Subject } from "./bench";
import { seedCallers } from "./callers";
import { composeTypeScriptApi } from "./hosts";

/**
 * How a seller's extension is paired. The host answers it by a name of its own, and its rows are Channels' and Auth's.
 * What it says of a SKU is kept in Inventory.
 */
export const connector: Subject = {
  context: "channels",
  mount: "channel-connector",
  prefix: "channels",
  others: ["inventory"],
  grants: {
    channels: [
      "SELECT, INSERT, UPDATE ON channel_connector_pairings, channel_connector_liveness_authority",
      "INSERT ON channel_connector_audit",
      // The connection is only locked. What waited for the seller is tried again.
      "SELECT, UPDATE ON channel_connections, channel_outbound_operations",
      // Whether the account closes, which a read of its orders locks.
      "SELECT, INSERT, UPDATE ON channel_tcgplayer_seller_binding_accounts",
      // How fast an extension uploads, which nobody changes while it is told, and how what it took stands.
      "SELECT, UPDATE ON platform_policy_documents",
      `SELECT ON platform_policy_document_history, channels_channel_listing_links,
        channel_inventory_snapshots, channel_inventory_snapshot_rows, channel_sync_runs, channel_sync_run_rows`,
      // Whose turn it is to send something to TCGplayer, and what it took besides listings.
      "SELECT, INSERT, UPDATE ON channel_connector_dispatch_windows",
      `SELECT ON channel_order_pull_operations, channel_live_export_operations,
        channel_tracking_writeback_operations`,
      // What it has brought.
      "SELECT, INSERT ON channel_connector_inbound_events",
      "INSERT ON channel_connector_inbound_payloads",
      // What it has read of the seller's orders, what was sold of them, and whose they are.
      "SELECT, UPDATE ON channel_order_history_scans",
      "SELECT, INSERT, UPDATE, DELETE ON channel_order_history_members",
      "SELECT, INSERT, UPDATE ON channel_order_history, channel_tcgplayer_seller_bindings",
      "SELECT, INSERT ON channel_order_history_revisions, channel_order_observations",
      "SELECT ON channel_order_absorption",
      // What it was asked about prices, and what is remembered of each card.
      "SELECT, UPDATE ON channel_seller_market_evidence_requests",
      "SELECT, INSERT, UPDATE ON channel_seller_market_evidence_subjects, channel_seller_market_evidence_products",
      // What an extension was asked about SKUs, which its answer takes away.
      "SELECT, DELETE ON channel_connector_sku_read_claims",
      "SELECT, INSERT ON event_store_events",
      "SELECT, INSERT, UPDATE ON event_store_streams",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
      // What a read waits for that names what it must see.
      `SELECT ON event_projection_blocked_streams, event_projection_poison_events, event_projection_recovery_markers,
        event_subscription_applications, event_subscription_checkpoints`,
    ],
    auth: [
      "SELECT, INSERT ON auth_connector_clients",
      "SELECT, INSERT, UPDATE ON auth_connector_grants",
      "SELECT ON auth_first_contact_proofs",
    ],
    inventory: [
      "SELECT, UPDATE ON inventory_channel_sku_links",
      "SELECT, INSERT, UPDATE ON inventory_channel_sku_form_assertions",
      // The item is only locked.
      "SELECT, UPDATE ON inventory_catalog_items",
      `SELECT ON inventory_catalog_external_product_references, inventory_catalog_external_catalog_item_references,
        inventory_items`,
    ],
  },
  seed: async (urls) => {
    const { pools, close } = composeTypeScriptApi(urls);
    try {
      const { callers, tokens } = await seedCallers(pools.auth, pools.identity);
      return { callers, secrets: tokens };
    } finally {
      await close();
    }
  },
};
