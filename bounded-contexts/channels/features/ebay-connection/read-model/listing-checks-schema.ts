import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";

// One mutable row per seller binding. Private SKU lookup survives a reconnect;
// observations and consent live only until this attempt completes or fails.
export const listingCheckMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20261215_channels_ebay_listing_checks",
    description: "Resume seller-requested Sandbox listing checks without holding the browser request open.",
    statements: [
      `CREATE TABLE IF NOT EXISTS channels_ebay_listing_checks (
  binding_id text PRIMARY KEY REFERENCES channels_ebay_seller_bindings(binding_id),
  account_id text NOT NULL, connection_id text NOT NULL,
  fence text NOT NULL, state text NOT NULL CHECK(state IN ('checking','failed','complete')),
  request jsonb, checked integer NOT NULL DEFAULT 0, total integer, checkpoint text,
  lease_id uuid, due_at timestamptz NOT NULL DEFAULT now(), attempts integer NOT NULL DEFAULT 0,
  restarts integer NOT NULL DEFAULT 0, deadline_at timestamptz NOT NULL DEFAULT now()+interval '15 minutes',
  result jsonb, skus jsonb NOT NULL DEFAULT '{}'
 )`,
      `CREATE INDEX IF NOT EXISTS channels_ebay_listing_checks_due_idx
 ON channels_ebay_listing_checks(due_at) WHERE state='checking'`,
    ],
  },
];
