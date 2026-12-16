import type { BcRetentionSweep } from "@chase-sets/bounded-context-module";

export const discoveryRetentionSweeps: readonly BcRetentionSweep[] = [
  {
    name: "expired-anonymous-product-alert-intents",
    tableName: "discovery_anonymous_product_alert_intents",
    predicateSql: "candidate.status IN ('claimed', 'expired') AND candidate.expires_at < now() - interval '30 days'",
    orderBySql: "candidate.expires_at ASC",
    intervalMs: 24 * 60 * 60 * 1_000,
    batchLimit: 500,
  },
  {
    // A decision only has to outlive the listing photo notification window (five minutes): a
    // replay of an older fact is dropped by its age before the ledger is read.
    name: "expired-listing-photo-notification-decisions",
    tableName: "discovery_listing_photo_notification_decisions",
    predicateSql: "candidate.recorded_at < now() - interval '1 day'",
    orderBySql: "candidate.recorded_at ASC",
    intervalMs: 60 * 60 * 1_000,
    batchLimit: 500,
  },
];
