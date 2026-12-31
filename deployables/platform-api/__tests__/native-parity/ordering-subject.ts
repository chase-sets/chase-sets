import type { Subject } from "./bench";
import { seedOrderingCheckout } from "./ordering-checkout-fixtures";
import { seedOrdering } from "./ordering-fixtures";
import { seedOrderingWrites } from "./ordering-writes-fixtures";

export const ordering: Subject = {
  context: "ordering",
  prefix: "marketplace",
  // What it follows: a TypeScript host asks them how far they are.
  others: [
    "catalog",
    "marketplace",
    "inventory",
    "fulfillment",
    "checkout",
    "payments",
    "settlement",
    // Whose policy says what an authenticity check costs.
    "commercial-terms",
  ],
  grants: {
    ordering: [
      `SELECT ON ordering_order_pages, ordering_order_line_pages, ordering_order_hold_pages,
        ordering_account_pages`,
      `SELECT ON ordering_payment_deadline_inputs, ordering_fulfillment_cancellation_inputs,
        ordering_offer_acceptance_inputs`,
      `SELECT ON ordering_order_refund_timeline_pages, ordering_order_refund_totals,
        ordering_order_support_money_pages, ordering_order_hold_reconciliations,
        ordering_order_payment_disputes`,
      `SELECT ON ordering_order_review_opportunity_pages, ordering_order_review_opportunity_sources,
        ordering_order_review_shipment_sources`,
      "SELECT ON ordering_postage_policy_pages, ordering_postage_policy_history",
      `SELECT ON event_projection_blocked_streams, event_projection_group_generations,
        event_projection_group_revisions, event_projection_poison_events, event_projection_recovery_markers,
        event_subscription_applications, event_subscription_checkpoints`,
      `SELECT ON ordering_market_listing_inputs, ordering_inventory_item_inputs, ordering_inventory_hold_inputs,
        ordering_catalog_card_variants, ordering_offer_order_admissions,
        platform_policy_documents`,
      `SELECT, INSERT, UPDATE, DELETE ON ordering_order_source_claims, ordering_seller_open_order_claims,
        ordering_listing_purchase_limit_claims, ordering_listing_quantity_claims`,
      "SELECT, UPDATE ON ordering_listing_quantities",
      "SELECT ON ordering_listing_quantity_start",
      "SELECT, INSERT, UPDATE ON ordering_listing_purchase_limit_usage, ordering_seller_order_capacity_inputs",
      "SELECT, INSERT ON event_store_events",
      "SELECT, INSERT, UPDATE ON event_store_streams",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
    ],
    marketplace: ["SELECT ON event_store_events"],
    checkout: ["SELECT ON event_store_events"],
    "commercial-terms": ["SELECT ON platform_policy_documents"],
    // What became of the stock of an order.
    inventory: ["SELECT ON event_store_events"],
  },
  seed: seedOrdering,
};

/** The same, with orders whose histories are whole and nothing its projections stop at. */
export const orderingWrites: Subject = { ...ordering, seed: seedOrderingWrites };

/** The same, with listings to buy and what earlier confirms left. */
export const orderingCheckout: Subject = { ...ordering, seed: seedOrderingCheckout };
