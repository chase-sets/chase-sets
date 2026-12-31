import type { Subject } from "./bench";
import { platformControl } from "./platform-control-subject";
import { seedPlatformReads } from "./platform-reads-fixtures";

/** What each context's own tables have to let the host read, besides what tells how far its projections are. */
const reads = {
  checkout: "checkout_session_pages, checkout_sell_list_confirmation_pages",
  "commercial-terms": "platform_policy_documents",
  fulfillment: "fulfillment_shipment_pages",
  marketplace: "marketplace_listing_pages",
  ordering: `ordering_order_pages, ordering_payment_deadline_inputs, ordering_order_payment_disputes,
    ordering_fulfillment_cancellation_inputs`,
  payments: "event_store_events",
  "platform-operations": `event_store_events, experience_platform_feedback_pages,
    platform_operations_reported_content_queue_pages, support_request_pages, support_return_label_sources,
    support_shipment_sources, support_order_sources, support_payment_dispute_sources`,
  pricing: `pricing_catalog_item_inputs, pricing_market_listing_inputs, pricing_market_state_snapshots,
    pricing_market_trades, pricing_platform_daily_rollups, pricing_product_market_aggregates`,
  settlement: "settlement_payout_pages, settlement_protection_reserve_facts, settlement_wallet_adjustment_pages",
} as const;

/** What operators read of more than one context. The host's name for it is that of the projections' routes. */
export const platformReads: Subject = {
  ...platformControl,
  control: "platform-control",
  prefix: "platform",
  grants: {
    ...platformControl.grants,
    ...Object.fromEntries(
      Object.entries(reads).map(([context, tables]) => [
        context,
        [...(platformControl.grants[context as keyof typeof reads] ?? []), `SELECT ON ${tables}`],
      ]),
    ),
  },
  seed: seedPlatformReads,
};
