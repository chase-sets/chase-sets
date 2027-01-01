import type { Subject } from "./bench";
import { seedPricing } from "./pricing-fixtures";

export const pricing: Subject = {
  context: "pricing",
  prefix: "marketplace",
  // What it follows, but for Identity, which every context needs.
  others: [
    "catalog",
    "inventory",
    "marketplace",
    "ordering",
    "fulfillment",
    "payments",
    "authenticity",
    "settlement",
    "channels",
    // Pricing Health reads what sellers are charged there.
    "commercial-terms",
  ],
  grants: {
    pricing: [
      "SELECT ON platform_policy_documents, pricing_repricing_policy_assignments",
      `SELECT, INSERT, UPDATE ON pricing_bulk_reprice_jobs, pricing_bulk_reprice_rows,
        pricing_bulk_reprice_create_rate_limit_buckets`,
      "SELECT, INSERT ON pricing_bulk_reprice_job_events",
      "SELECT, INSERT, DELETE ON pricing_bulk_reprice_job_inputs",
      `SELECT ON pricing_repricing_policies, pricing_repricing_halts, pricing_repricing_listing_outcomes,
        pricing_repricing_policy_listing_pauses, pricing_repricing_daily_change_budgets,
        pricing_market_listing_inputs, pricing_market_trades`,
      `SELECT ON pricing_repricing_configuration_heads, pricing_repricing_configuration_requests,
        pricing_shipping_evidence, event_store_events`,
      "INSERT ON event_store_events",
      "SELECT, INSERT, UPDATE ON event_store_streams",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
      `SELECT, INSERT ON pricing_recommendation_jobs, pricing_recommendation_job_events,
        pricing_recommendation_work_units`,
      `SELECT ON pricing_catalog_category_inputs, pricing_catalog_item_inputs, pricing_inventory_item_inputs,
        pricing_repricing_dry_run_traces`,
      `SELECT, INSERT ON pricing_repricing_dry_runs, pricing_repricing_dry_run_jobs,
        pricing_repricing_dry_run_job_events`,
      // A policy uses up the run it is made of.
      "UPDATE ON pricing_repricing_dry_runs",
      // One that no event holds is taken away.
      "INSERT, UPDATE, DELETE ON pricing_repricing_configuration_heads, pricing_repricing_configuration_requests",
      "SELECT, INSERT, UPDATE ON pricing_repricing_standing",
      "SELECT, INSERT ON event_configuration_store_identity, event_configuration_guard_history",
      "SELECT, INSERT, UPDATE ON event_configuration_journal_heads, event_owner_stream_invalidations",
      "SELECT, UPDATE ON event_owner_stream_reservations",
      // The first is a view, which reads what it is made of as its owner.
      `SELECT ON pricing_recommendation_feed, pricing_recommendation_pages, pricing_recommendation_jobs,
        pricing_daily_product_rollups, pricing_market_state_snapshots, pricing_product_market_aggregates,
        pricing_inventory_hold_inputs`,
      "SELECT ON pricing_buyer_offer_inputs, pricing_order_signal_lines, pricing_fulfillment_signal_lines",
      `SELECT ON pricing_forecast_grades, pricing_demand_curve_versions, pricing_demand_curve_points,
        pricing_inventory_acquisition_lots`,
      `SELECT ON event_projection_blocked_streams, event_projection_poison_events,
        event_projection_recovery_markers, event_subscription_checkpoints`,
    ],
    catalog: ["SELECT ON catalog_categories"],
    marketplace: [
      "SELECT ON marketplace_listing_pages",
      // It decides on prices by what is in force here, and is told before that changes.
      "SELECT, INSERT ON event_configuration_store_identity, event_configuration_guard_history",
      "SELECT, INSERT, UPDATE ON event_configuration_journal_heads",
      "SELECT, UPDATE ON event_request_terminals",
    ],
    "commercial-terms": ["SELECT ON commercial_terms_account_pages, platform_policy_documents"],
  },
  seed: seedPricing,
  hasStreams: true,
};
