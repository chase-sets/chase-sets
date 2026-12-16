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
  // A withdrawal only has to outlive the evidence it shadows. Evidence is captured before
  // it is recorded (within minutes of clock tolerance), and evidence older than the window
  // is never projected, so a day past the window no replay can reach the subject.
  {
    name: "pricing-seller-market-subject-withdrawals",
    tableName: "pricing_seller_market_subject_withdrawals",
    predicateSql: `candidate.withdrawn_through < CURRENT_TIMESTAMP - make_interval(secs => ${sellerMarketEvidenceRetentionSeconds + 86_400})`,
    orderBySql: "candidate.withdrawn_through ASC, candidate.subject ASC",
    intervalMs: 3_600_000,
    batchLimit: 500,
  },
];
