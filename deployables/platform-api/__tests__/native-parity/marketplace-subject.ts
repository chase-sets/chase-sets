import type { Subject } from "./bench";
import { seedMarketplace } from "./marketplace-fixtures";

export const marketplace: Subject = {
  context: "marketplace",
  // What it follows: a TypeScript host asks them how far they are.
  others: ["catalog", "inventory", "ordering", "fulfillment", "settlement", "pricing", "payments"],
  grants: {
    marketplace: [
      `SELECT ON marketplace_listing_pages, marketplace_account_pages,
        marketplace_seller_listing_availability_pages, marketplace_seller_order_capacity_pages`,
      "SELECT ON marketplace_supply_items, marketplace_supply_holds, marketplace_supply_locations",
      "SELECT ON marketplace_catalog_items, marketplace_catalog_item_pictures",
      "SELECT ON platform_policy_documents, platform_policy_document_history",
      `SELECT ON event_projection_blocked_streams, event_projection_group_generations,
        event_projection_group_revisions, event_projection_poison_events, event_projection_recovery_markers,
        event_store_events, event_subscription_applications, event_subscription_checkpoints`,
    ],
  },
  seed: seedMarketplace,
};
