import type { Subject } from "./bench";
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
        ordering_account_pages, ordering_seller_open_order_claims`,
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
      "SELECT ON ordering_order_source_claims",
      "SELECT, UPDATE ON ordering_listing_purchase_limit_claims, ordering_listing_purchase_limit_usage",
      "SELECT, INSERT ON event_store_events",
      "SELECT, INSERT, UPDATE ON event_store_streams",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
    ],
    marketplace: ["SELECT ON event_store_events"],
    checkout: ["SELECT ON event_store_events"],
    "commercial-terms": ["SELECT ON platform_policy_documents"],
  },
  seed: seedOrdering,
};

/** The same, with orders whose histories are whole and nothing its projections stop at. */
export const orderingWrites: Subject = { ...ordering, seed: seedOrderingWrites };
