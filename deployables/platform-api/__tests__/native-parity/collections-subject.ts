import type { Subject } from "./bench";
import { seedCollections } from "./collections-fixtures";

export const collections: Subject = {
  context: "collections",
  others: ["catalog", "pricing"],
  grants: {
    catalog: ["SELECT ON catalog_admin_catalog_item_detail_pages, catalog_blueprints, catalog_dimension_options"],
    collections: [
      `SELECT ON collections_catalog_dimension_options, collections_catalog_dimensions, collections_catalog_items,
        collections_saved_list_lines, collections_saved_list_market_estimates, collections_saved_list_picker,
        collections_saved_list_summaries, collections_saved_list_valuation_lines,
        collections_saved_list_valuation_lists, event_projection_blocked_streams, event_projection_poison_events,
        event_projection_recovery_markers, event_subscription_checkpoints`,
      "SELECT, UPDATE ON collections_anonymous_owner_activation",
      "SELECT, INSERT, UPDATE ON collections_anonymous_saved_list_intents, event_store_streams",
      "SELECT, INSERT, UPDATE, DELETE ON collections_saved_list_operations",
      "SELECT, INSERT ON event_store_events",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
    ],
  },
  seed: seedCollections,
};
