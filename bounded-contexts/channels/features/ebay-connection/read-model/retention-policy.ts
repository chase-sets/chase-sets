import type { BcRetentionExemption, BcRetentionSweep } from "@chase-sets/bounded-context-module";

export const ebayListingCheckRetention: readonly BcRetentionExemption[] = [
  {
    tableName: "channels_ebay_listing_checks",
    owner: "channels",
    reason:
      "One current check per seller binding protects unresolved stock and retains the SKU needed to verify a missing link. A new check replaces it and account deletion clears it.",
  },
];

export const ebayConnectionRetentionSweeps: readonly BcRetentionSweep[] = [
  {
    name: "expired-ebay-oauth-attempts",
    tableName: "channels_ebay_oauth_attempts",
    predicateSql: "candidate.expires_at < CURRENT_TIMESTAMP",
    orderBySql: "candidate.expires_at ASC, candidate.state_hash ASC",
    intervalMs: 60 * 60 * 1000,
    batchLimit: 500,
  },
];
