import type { BcRetentionExemption, BcRetentionSweep } from "@chase-sets/bounded-context-module";

export const marketplaceRetentionSweeps: readonly BcRetentionSweep[] = [
  {
    name: "expired-anonymous-listing-draft-intents",
    tableName: "marketplace_anonymous_listing_draft_intents",
    predicateSql: "candidate.status IN ('claimed', 'expired') AND candidate.expires_at < now() - interval '30 days'",
    orderBySql: "candidate.expires_at ASC",
    intervalMs: 24 * 60 * 60 * 1_000,
    batchLimit: 500,
  },
  {
    name: "old-unlisted-stock-reviews",
    tableName: "marketplace_unlisted_stock_reviews",
    predicateSql: "candidate.status IN ('ready', 'completed') AND candidate.updated_at < now() - interval '30 days'",
    orderBySql: "candidate.updated_at ASC",
    intervalMs: 24 * 60 * 60 * 1_000,
    batchLimit: 500,
  },
  {
    name: "old-unlisted-stock-review-items",
    tableName: "marketplace_unlisted_stock_review_items",
    predicateSql:
      "NOT EXISTS (SELECT 1 FROM marketplace_unlisted_stock_reviews AS review WHERE review.account_id = candidate.account_id)",
    orderBySql: "candidate.updated_at ASC",
    intervalMs: 24 * 60 * 60 * 1_000,
    batchLimit: 5_000,
  },
];

export const marketplaceRetentionExemptions: readonly BcRetentionExemption[] = [
  {
    tableName: "marketplace_inventory_draft_receipts",
    owner: "marketplace",
    reason:
      "Immutable message dedupe and possible-send reconciliation survive rollback, staging cleanup and day-after replay.",
  },
  {
    tableName: "marketplace_review_opportunity_work",
    owner: "marketplace",
    reason:
      "Publication generations and explicit absence survive replay and retries without resurrecting older opportunities.",
  },
  {
    tableName: "marketplace_review_opportunity_backfill",
    owner: "marketplace",
    reason: "Durable historical publication cursor resumes after worker replacement.",
  },
  {
    tableName: "marketplace_managed_offer_recovery",
    owner: "marketplace",
    reason: "Durable keyset continuation ensures managed Offer recovery visits the tail across worker replacements.",
  },
  {
    tableName: "marketplace_channel_inbound_clamps",
    owner: "marketplace",
    reason:
      "Clamp ownership and recovery rows are durable safety evidence; deleting them could reactivate an ambiguous Listing or lose the sole-owner proof required for recovery.",
  },
  {
    tableName: "marketplace_order_listing_quantities",
    owner: "marketplace",
    reason: "An Order can be cancelled long after it was placed, and its units then return to the Listings named here.",
  },
  {
    tableName: "marketplace_listing_quantity_start",
    owner: "marketplace",
    reason: "One row: when sales began to use up typed quantities. Without it earlier sales would be counted.",
  },
  {
    tableName: "marketplace_supply_holds",
    owner: "marketplace",
    reason: "Supply-hold rows are mutable Inventory projections and must accept later lifecycle events.",
  },
];
