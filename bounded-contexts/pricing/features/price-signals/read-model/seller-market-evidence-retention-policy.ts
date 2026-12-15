import type { BcRetentionSweep } from "@chase-sets/bounded-context-module";

// Issue: https://github.com/chase-sets/chase-sets/issues/12496
/**
 * Seller-private market evidence is kept for the seller's pricing for this long after
 * capture. Elapsed seconds, never calendar days. Sales and asks cascade with their capture.
 */
export const sellerMarketEvidenceRetentionSeconds = 180 * 86_400;

export const pricingSellerMarketEvidenceRetentionSweeps: readonly BcRetentionSweep[] = [
  {
    name: "pricing-seller-market-captures",
    tableName: "pricing_seller_market_captures",
    predicateSql: `candidate.captured_at < CURRENT_TIMESTAMP - make_interval(secs => ${sellerMarketEvidenceRetentionSeconds})`,
    orderBySql: "candidate.captured_at ASC, candidate.request_id ASC, candidate.provider_product_id ASC",
    intervalMs: 3_600_000,
    batchLimit: 100,
  },
];
