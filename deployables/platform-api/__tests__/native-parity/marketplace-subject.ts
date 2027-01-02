import type { Subject } from "./bench";
import { seedMarketplace } from "./marketplace-fixtures";

export const marketplace: Subject = {
  context: "marketplace",
  // What it follows: a TypeScript host asks them how far they are.
  others: [
    "catalog",
    "inventory",
    "ordering",
    "fulfillment",
    "settlement",
    "pricing",
    "payments",
    // And what a seller is charged is read there.
    "commercial-terms",
    // And whether an item may still sell in a listing outside.
    "channels",
  ],
  grants: {
    // Whether every worker reads what becomes of an offer.
    control: ["SELECT ON platform_control_leases, platform_worker_heartbeats, platform_worker_quiesces"],
    "commercial-terms": ["SELECT ON commercial_terms_account_pages, platform_policy_documents"],
    identity: ["SELECT ON event_store_events"],
    pricing: ["SELECT ON pricing_market_price_estimates"],
    channels: ["SELECT ON channels_ebay_card_origins, channels_ebay_sale_links"],
    // What of an item is there, before Marketplace has heard of it.
    inventory: ["SELECT ON event_store_events, event_store_streams"],
    // Where the order of an accepted offer takes its place.
    ordering: [
      "SELECT ON ordering_market_listing_inputs, ordering_listing_quantity_start, ordering_seller_open_order_claims",
      "SELECT, UPDATE ON ordering_listing_quantities",
      "SELECT, INSERT, UPDATE ON ordering_seller_order_capacity_inputs",
      "SELECT, INSERT, UPDATE, DELETE ON ordering_listing_quantity_claims, ordering_offer_order_admissions",
    ],
    marketplace: [
      `SELECT ON marketplace_listing_pages, marketplace_account_pages,
        marketplace_seller_listing_availability_pages, marketplace_seller_order_capacity_pages`,
      "SELECT ON marketplace_supply_items, marketplace_supply_holds, marketplace_supply_locations",
      `SELECT ON marketplace_catalog_items, marketplace_catalog_item_pictures, marketplace_catalog_blueprints,
        marketplace_catalog_categories, marketplace_catalog_dimensions, marketplace_catalog_dimension_options`,
      `SELECT ON marketplace_offer_pages, marketplace_offer_seller_declines, marketplace_buyer_offer_policy_pages,
        marketplace_buyer_offer_policy_memberships, marketplace_managed_offer_audit`,
      "SELECT ON marketplace_offer_payment_authorizations, marketplace_buyer_payment_instruments",
      `SELECT ON marketplace_review_pages, marketplace_review_account_sources, marketplace_review_summary_pages,
        marketplace_review_eligibility_pages, marketplace_review_order_sources`,
      `SELECT ON marketplace_seller_metrics_summary_pages, marketplace_seller_metrics_order_sources,
        marketplace_seller_metrics_shipment_sources, marketplace_seller_metrics_support_request_sources,
        marketplace_seller_metrics_payment_disputes`,
      "SELECT ON marketplace_unlisted_stock_reviews, marketplace_unlisted_stock_review_items",
      "SELECT ON platform_policy_documents, platform_policy_document_history",
      `SELECT ON event_projection_blocked_streams, event_projection_group_generations,
        event_projection_group_revisions, event_projection_poison_events, event_projection_recovery_markers,
        event_store_events, event_store_streams, event_subscription_applications, event_subscription_checkpoints`,
      "INSERT, UPDATE ON marketplace_unlisted_stock_reviews",
      "UPDATE ON marketplace_unlisted_stock_review_items",
      "SELECT, INSERT, UPDATE ON marketplace_anonymous_listing_draft_intents",
      // An item that is listed before Marketplace has heard of it.
      "INSERT, UPDATE ON marketplace_supply_items, marketplace_supply_locations",
      "INSERT ON event_store_events",
      "INSERT, UPDATE ON event_store_streams",
      // Whoever changes a listing closes it to those who decide on it first.
      "SELECT ON event_configuration_store_identity",
      "SELECT, INSERT, UPDATE ON event_owner_stream_invalidations",
      "SELECT, UPDATE ON event_owner_stream_reservations, event_request_terminals",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
    ],
  },
  seed: seedMarketplace,
};
