import type { Subject } from "./bench";
import { seedInventory } from "./inventory-fixtures";

export const inventory: Subject = {
  context: "inventory",
  // What it follows.
  others: ["catalog", "ordering", "fulfillment", "marketplace", "pricing", "checkout"],
  grants: {
    inventory: [
      `SELECT ON inventory_items, inventory_holds, inventory_item_ledger, inventory_storage_locations,
        inventory_channel_stock_allocations, inventory_restock_decisions, inventory_mutation_attempts`,
      `SELECT ON inventory_recovered_items, inventory_recovered_item_audit, inventory_recovered_item_values`,
      `SELECT ON inventory_catalog_items, inventory_catalog_dimension_options,
        inventory_catalog_external_product_references, inventory_catalog_external_catalog_item_references`,
      `SELECT ON inventory_import_batches, inventory_import_batch_rows, inventory_import_batch_jobs,
        inventory_import_batch_job_events,
        inventory_import_connector_shadows, inventory_import_draft_listing_outbox,
        inventory_import_account_sku_mappings, inventory_catalog_gtins`,
      `SELECT, INSERT, UPDATE ON inventory_switch_runs, inventory_switch_revisions, inventory_switch_attempts,
        inventory_switch_cutover_baselines`,
      "SELECT, INSERT ON inventory_switch_parts, inventory_switch_members",
      // A new record takes the place of an old one, whose parts go with it.
      "DELETE ON inventory_switch_runs",
      "SELECT, UPDATE ON inventory_channel_sku_links",
      `SELECT, INSERT, UPDATE ON inventory_channel_sku_form_assertions, inventory_channel_sku_fences`,
      "SELECT, INSERT, UPDATE, DELETE ON inventory_channel_sku_review_looks",
      // To hold a card while an answer about it is worked out. No card is changed.
      "UPDATE ON inventory_catalog_items",
      `SELECT ON inventory_turnaround_items, inventory_turnaround_sales, inventory_turnaround_receipt_entries,
        inventory_turnaround_listings, inventory_turnaround_listing_states`,
      `SELECT ON event_projection_blocked_streams, event_projection_group_generations,
        event_projection_group_revisions, event_projection_poison_events, event_projection_recovery_markers,
        event_store_events, event_subscription_applications, event_subscription_checkpoints`,
      // What a change stores.
      `SELECT, INSERT, UPDATE ON inventory_mutation_attempts, inventory_storage_locations,
        inventory_certificate_holders, inventory_item_adjustment_idempotency, event_store_streams`,
      // What a seller picks for a row of a file.
      "UPDATE ON inventory_import_batches, inventory_import_batch_rows",
      "INSERT, UPDATE ON inventory_import_account_sku_mappings",
      // What is left to the import jobs.
      `INSERT ON inventory_import_batch_job_inputs, inventory_import_snapshot_rows, inventory_import_batches,
        inventory_import_batch_jobs`,
      // The hash of the copied rows follows once they are read again.
      "SELECT, INSERT, UPDATE ON inventory_import_commit_inputs",
      "SELECT, INSERT ON inventory_import_batch_job_events, inventory_import_batch_work_units",
      // Whoever changes stock closes it to those who decide on it first.
      "SELECT, INSERT, UPDATE ON event_owner_stream_invalidations",
      "SELECT, UPDATE ON event_owner_stream_reservations",
      "INSERT ON event_store_events",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
    ],
    // Its requests rest on what there is in stock.
    marketplace: [
      "SELECT ON event_configuration_store_identity",
      "SELECT, UPDATE ON event_request_terminals",
      // To wait for handled events alone, as the host's README says.
      "SELECT ON event_store_events",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
    ],
    // What a card is worth.
    pricing: ["SELECT ON pricing_market_price_estimates"],
    // Whose stock a buyer's checkout wants.
    checkout: ["SELECT ON event_store_events, event_store_streams"],
  },
  seed: seedInventory,
  hasStreams: true,
};
