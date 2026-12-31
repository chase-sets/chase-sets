import type { Subject } from "./bench";
import { seedDiscovery } from "./discovery-fixtures";

export const discovery: Subject = {
  context: "discovery",
  prefix: "marketplace",
  // What it follows: a TypeScript host asks them how far they are.
  others: ["catalog", "marketplace", "checkout", "inventory", "ordering", "collections"],
  grants: {
    discovery: [
      `SELECT ON discovery_item_detail_pages, discovery_item_detail_product_contents,
        discovery_item_detail_sell_list_lines, discovery_slug_redirects, discovery_categories`,
      `SELECT ON discovery_market_listings, discovery_market_accounts, discovery_market_account_reviews,
        discovery_market_supply_items, discovery_market_supply_locations, discovery_market_supply_holds,
        discovery_offer_demand_matches, discovery_buyer_offer_standing`,
      `SELECT ON discovery_google_shopping_feed_rows, discovery_google_shopping_sync_jobs,
        discovery_google_shopping_sync_job_events,
        discovery_search_catalog_reference_records, discovery_search_items, discovery_saved_list_picker,
        discovery_product_alert_pages, discovery_search_item_identity_terms`,
      `SELECT ON discovery_search_catalog_blueprint_dimensions, discovery_search_catalog_dimensions,
        discovery_search_catalog_dimension_options, platform_policy_documents`,
      `SELECT ON event_projection_blocked_streams, event_projection_poison_events,
        event_projection_recovery_markers, event_subscription_checkpoints`,
      "SELECT, INSERT, UPDATE ON discovery_anonymous_product_alert_intents, event_store_streams",
      "SELECT, INSERT ON event_store_events, discovery_google_shopping_sync_job_events",
      "INSERT ON discovery_google_shopping_sync_jobs",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
    ],
  },
  seed: seedDiscovery,
  hasStreams: true,
};
