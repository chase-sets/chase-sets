import type { Subject } from "./bench";
import { inventory } from "./inventory-subject";

/** Inventory with all that a correction of a graded card asks besides. */
export const slabCorrection: Subject = {
  ...inventory,
  others: [...inventory.others, "channels", "commercial-terms", "settlement", "payments"],
  grants: {
    ...inventory.grants,
    // Where a card's listings end and a new draft is made.
    marketplace: [
      ...inventory.grants.marketplace!,
      `SELECT ON marketplace_supply_items, marketplace_supply_holds, marketplace_supply_locations,
        marketplace_catalog_items, marketplace_account_pages, platform_policy_documents, event_store_streams`,
      "INSERT, UPDATE ON marketplace_supply_items, marketplace_supply_locations, event_store_streams",
      "INSERT ON event_store_events",
      "SELECT, INSERT, UPDATE ON event_owner_stream_invalidations",
      "SELECT, UPDATE ON event_owner_stream_reservations",
    ],
    // What a seller is charged.
    "commercial-terms": ["SELECT ON commercial_terms_account_pages, platform_policy_documents"],
    identity: ["SELECT ON event_store_events"],
    // Whether the card may be for sale elsewhere, and the seller's own eBay listing it came from.
    channels: [
      `SELECT ON channel_connections, channel_outbound_lanes, channel_outbound_operations,
        channels_channel_listing_links, channels_ebay_disconnect_records, channels_ebay_listing_checks,
        channels_ebay_new_listings, channels_ebay_order_lines, channels_ebay_seller_bindings,
        channels_listing_publication_facts, event_store_events`,
      "SELECT, UPDATE ON channels_ebay_listing_stock, channels_ebay_order_reads, channels_ebay_sale_links",
      "SELECT, INSERT ON channels_ebay_card_origins",
      "SELECT, DELETE ON channels_ebay_listing_photos",
    ],
  },
};
