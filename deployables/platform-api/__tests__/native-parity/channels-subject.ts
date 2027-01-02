import type { Subject } from "./bench";
import { seedChannels } from "./channels-fixtures";

export const channels: Subject = {
  context: "channels",
  // What it follows, which a TypeScript host asks how far it is, and whose data a sale's earnings are made of.
  others: ["catalog", "marketplace", "inventory", "fulfillment", "ordering", "settlement"],
  grants: {
    channels: [
      // Not where a credential is kept, nor a pairing's code.
      `SELECT (connection_id, account_id, provider_key, environment, status, created_at, created_at_instant, bindings)
        ON channel_connections`,
      `SELECT (connection_id, pairing_id, state, account_id, user_id, revision, grant_id, code_expires_at, created_sequence)
        ON channel_connector_pairings`,
      // Who asks how a sync by hand stands ends a pairing that is over. The connection is only locked.
      "UPDATE ON channel_connections, channel_connector_pairings",
      "INSERT, UPDATE ON channel_connector_liveness_authority",
      `SELECT ON channel_connector_liveness_authority, channel_tcgplayer_seller_bindings,
        channel_seller_market_evidence_requests`,
      `SELECT ON channel_reconciliation_state, channel_reconciliation_items, channel_reconciliation_findings,
        channel_drift_decisions, channel_outbound_lanes, channel_outbound_operations`,
      `SELECT ON channel_order_absorption, channel_order_attention, channel_order_history,
        channel_order_history_scans, channel_order_observations`,
      // What the seller turns on and off, and what they answer of an order.
      "INSERT, UPDATE ON channel_order_absorption",
      // What they answer to a difference, and what is sent for it. An answer only locks the first three.
      "UPDATE ON channel_reconciliation_state, channel_reconciliation_items, channels_channel_listing_links",
      `INSERT, UPDATE ON channel_drift_decisions, channel_outbound_lanes, channel_outbound_operations,
        channels_ebay_listing_looks`,
      "SELECT, INSERT ON channel_drift_decision_operations",
      "UPDATE ON channel_order_attention, channel_order_history_scans, channel_order_observations",
      "SELECT, UPDATE ON channel_order_consumer, channel_order_history_members",
      // The files of orders they upload.
      "INSERT ON channel_order_history",
      "SELECT, INSERT ON channel_order_history_revisions",
      "SELECT, INSERT, UPDATE ON channel_order_history_files, channel_tcgplayer_seller_binding_accounts",
      // The files of a sync by hand, and what they say of one.
      "INSERT ON channel_inventory_snapshots, channel_inventory_snapshot_rows",
      "SELECT, INSERT, UPDATE ON channel_export_schema_pins",
      "SELECT ON channel_sync_run_rows",
      "INSERT ON channel_sync_runs, channel_sync_run_rows",
      "UPDATE ON channel_sync_runs",
      // What a connection had, which is given up as it ends.
      `DELETE ON channel_seller_market_evidence_requests, channel_seller_market_evidence_subjects,
        channel_tcgplayer_seller_bindings`,
      "SELECT ON channel_seller_market_evidence_subjects",
      "SELECT, INSERT ON channel_seller_market_evidence_pending_withdrawals",
      // How a run ends, with what it was made of, and what it held paused.
      "DELETE ON channel_outbound_operations",
      `SELECT ON channel_tracking_writeback_operations, channels_channel_publication_operations,
        channel_outbound_reservation_settlements`,
      "INSERT ON channels_channel_publication_operations, channel_outbound_reservation_settlements",
      "UPDATE ON channel_outbound_reservation_settlements",
      "INSERT, UPDATE ON channels_manual_sync_clamp_status",
      // What they answer to what waits, by the health policy in force, whose table the answer locks.
      "INSERT, UPDATE ON channel_connection_health, channel_connection_attention",
      "SELECT, UPDATE ON platform_policy_documents",
      "SELECT ON channel_health_observations, platform_policy_document_history",
      // The grants that end before a connection changes.
      "SELECT, INSERT ON event_configuration_store_identity, event_configuration_guard_history",
      "SELECT, INSERT, UPDATE ON event_configuration_journal_heads",
      "SELECT ON channel_fulfillment_orders, channel_order_lines, channels_ebay_order_lines",
      "SELECT ON channels_ebay_listing_looks, channels_ebay_sale_links",
      `SELECT ON channel_connection_health, channel_connection_attention, channel_live_export_operations,
        channel_order_pull_operations, channel_sync_runs, channels_manual_sync_clamp_status`,
      "SELECT ON channel_inventory_snapshots, channel_inventory_snapshot_rows",
      `SELECT ON channels_channel_listing_links, channels_channel_mappings, channels_connection_facts,
        channels_connection_publication_settings, channels_connection_shipped_message_settings,
        channels_external_catalog_item_reference_facts, channels_external_product_reference_facts,
        channels_inventory_item_facts, channels_listing_publication_facts`,
      `SELECT ON event_projection_blocked_streams, event_projection_group_generations,
        event_projection_group_revisions, event_projection_poison_events, event_projection_recovery_markers,
        event_store_events, event_subscription_applications, event_subscription_checkpoints`,
      "SELECT, INSERT, UPDATE ON event_store_streams",
      "INSERT ON event_store_events",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
    ],
    // The grant of a pairing, but for what the extension signs in with.
    auth: [
      `SELECT (grant_id, connection_id, account_id, pairing_id, user_id, revoked_at, expires_at, revision)
        ON auth_connector_grants`,
      "UPDATE ON auth_connector_grants",
    ],
    fulfillment: [
      `SELECT ON fulfillment_channel_fulfillment_record_tenant_resolutions, fulfillment_postage_label_operations`,
    ],
    inventory: [
      // Which card a SKU is, for how much of the stock is looked at.
      "SELECT ON event_store_events, inventory_holds, inventory_switch_cutover_baselines, inventory_channel_sku_links",
    ],
    marketplace: [
      "SELECT, INSERT ON event_configuration_store_identity, event_configuration_guard_history",
      "SELECT, INSERT, UPDATE ON event_configuration_journal_heads",
      // What a sync by hand pauses, and what of it goes back on sale.
      "INSERT, DELETE ON marketplace_channel_inbound_clamps",
      "SELECT, UPDATE ON marketplace_channel_inbound_clamps, event_owner_stream_reservations, event_request_terminals",
      `SELECT ON marketplace_listing_pages, marketplace_supply_items, marketplace_supply_locations,
        marketplace_supply_holds, marketplace_catalog_items, marketplace_account_pages, platform_policy_documents,
        platform_policy_document_history`,
      // Whether the Catalog's word on a listing's item has arrived.
      `SELECT ON event_projection_blocked_streams, event_projection_group_generations,
        event_projection_recovery_markers, event_subscription_applications, event_subscription_checkpoints`,
      "SELECT, INSERT ON event_store_events",
      "SELECT, INSERT, UPDATE ON event_store_streams, event_owner_stream_invalidations",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
    ],
    ordering: ["SELECT ON ordering_order_line_pages, ordering_order_pages"],
    settlement: [
      `SELECT ON settlement_ledger_entry_pages, settlement_marketplace_label_postage,
        settlement_order_fulfillment_sources`,
    ],
  },
  seed: seedChannels,
};
