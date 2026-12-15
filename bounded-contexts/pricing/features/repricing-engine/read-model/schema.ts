import { durableJobSchemaSql } from "@chase-sets/platform-runtime/durable-job-store";
import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";
import { rowLeaseTableSql } from "@chase-sets/event-core-postgres/row-lease";
import { pricingListingOutcomeSchemaSql, pricingRepricingDigestSchemaSql } from "./migrations";

/** One row lease per product admits a single repricing round at a time. */
export const pricingProductRoundLeaseTable = "pricing_repricing_product_round_leases";

const shippingApplicationSql = `ALTER TABLE pricing_repricing_listing_outcomes
  ADD COLUMN IF NOT EXISTS shipping_application jsonb NULL`;

/**
 * Durable signal work, seller-visible evaluation facts, and the two small
 * coordination ledgers owned by the reactive repricing engine.
 */
export const pricingRepricingEngineSchemaSql = `
${pricingListingOutcomeSchemaSql}
${shippingApplicationSql};
${pricingRepricingDigestSchemaSql}
${durableJobSchemaSql({
  jobsTable: "pricing_repricing_evaluation_jobs",
  eventsTable: "pricing_repricing_evaluation_job_events",
})}

CREATE TABLE IF NOT EXISTS pricing_repricing_policy_evaluations (
  evaluation_id text PRIMARY KEY,
  policy_id text NOT NULL,
  policy_revision text NOT NULL,
  seller_account_id text NOT NULL,
  catalog_catalog_item_id text NOT NULL,
  product_id text NOT NULL,
  trigger_kind text NOT NULL,
  trigger_event_id text NOT NULL,
  trigger_signal_version text NOT NULL,
  listings_evaluated integer NOT NULL,
  listings_changed integer NOT NULL,
  listings_skipped integer NOT NULL,
  listing_traces jsonb NOT NULL,
  signal_to_evaluation_latency_ms integer NOT NULL,
  evaluated_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS pricing_repricing_policy_evaluations_policy_idx
  ON pricing_repricing_policy_evaluations (policy_id, evaluated_at DESC);

CREATE INDEX IF NOT EXISTS pricing_repricing_policy_evaluations_product_idx
  ON pricing_repricing_policy_evaluations (catalog_catalog_item_id, product_id, evaluated_at DESC);

CREATE TABLE IF NOT EXISTS pricing_repricing_daily_change_budgets (
  seller_account_id text NOT NULL,
  budget_day date NOT NULL,
  changes_reserved integer NOT NULL CHECK (changes_reserved >= 0),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (seller_account_id, budget_day)
);

CREATE TABLE IF NOT EXISTS pricing_repricing_product_round_cooldowns (
  catalog_catalog_item_id text NOT NULL,
  product_id text NOT NULL,
  next_eligible_at timestamptz NOT NULL,
  last_trigger_event_id text NOT NULL,
  same_direction_rounds integer NOT NULL DEFAULT 0,
  last_direction text NULL CHECK (last_direction IN ('up', 'down')),
  frozen_until timestamptz NULL,
  tripped_at timestamptz NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (catalog_catalog_item_id, product_id)
);

CREATE TABLE IF NOT EXISTS pricing_repricing_policy_listing_pauses (
  listing_id text PRIMARY KEY,
  policy_id text NOT NULL,
  paused_at timestamptz NOT NULL,
  input_available_since timestamptz NULL,
  resumed_at timestamptz NULL,
  updated_at timestamptz NOT NULL
);

ALTER TABLE pricing_repricing_product_round_cooldowns
  ADD COLUMN IF NOT EXISTS same_direction_rounds integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_direction text NULL CHECK (last_direction IN ('up', 'down')),
  ADD COLUMN IF NOT EXISTS frozen_until timestamptz NULL,
  ADD COLUMN IF NOT EXISTS tripped_at timestamptz NULL;

CREATE TABLE IF NOT EXISTS pricing_repricing_daily_sweep_cursor (
  sweep_name text PRIMARY KEY,
  sweep_day date NOT NULL,
  after_catalog_item_id text NULL,
  after_product_id text NULL,
  completed boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL
);

${rowLeaseTableSql(pricingProductRoundLeaseTable)};
`;

export const pricingRepricingEngineSchemaMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20261213_pricing_shipping_application",
    description: "Keep the last applied shipping comparison through no-op evaluations and fact compaction.",
    statements: [shippingApplicationSql],
  },
  {
    migrationId: "20261123_pricing_evaluated_decision_recovery",
    description: "Enroll only new decisions and retain the recovery gate and bounded scan position.",
    statements: [
      `SET LOCAL lock_timeout = '5s';
       ALTER TABLE pricing_evaluated_decisions ADD COLUMN IF NOT EXISTS terminal_witness_token uuid,
       DROP CONSTRAINT IF EXISTS pricing_evaluated_decisions_status_check,
       ADD CONSTRAINT pricing_evaluated_decisions_status_check
         CHECK (status IN ('PREPARED', 'RECOVERING', 'COMMITTED', 'ABORTED'));
       CREATE TABLE IF NOT EXISTS pricing_evaluated_decision_recovery_cursor (
         singleton boolean PRIMARY KEY CHECK (singleton),
         last_request_id text
       )`,
    ],
  },
  {
    migrationId: "20261123_pricing_evaluated_decision_recovery_index",
    description: "Page through active Evaluated Decisions by request ID.",
    statements: [
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS pricing_evaluated_decisions_recovery_idx
       ON pricing_evaluated_decisions (request_id) WHERE status IN ('PREPARED', 'RECOVERING')`,
    ],
  },
  {
    migrationId: "20260914_pricing_repricing_spiral_breaker",
    description: "Retain product-scoped repricing direction and automatic freeze expiry in the cooldown ledger.",
    statements: [
      `ALTER TABLE pricing_repricing_product_round_cooldowns
       ADD COLUMN IF NOT EXISTS same_direction_rounds integer NOT NULL DEFAULT 0,
       ADD COLUMN IF NOT EXISTS last_direction text NULL CHECK (last_direction IN ('up', 'down')),
       ADD COLUMN IF NOT EXISTS frozen_until timestamptz NULL,
       ADD COLUMN IF NOT EXISTS tripped_at timestamptz NULL`,
    ],
  },
  {
    migrationId: "20260916_pricing_listing_outcomes",
    description: "Retain repricing listing facts and convergent current outcomes with digest-proven compaction.",
    statements: [pricingListingOutcomeSchemaSql],
  },
  {
    migrationId: "20260922_pricing_repricing_digest",
    description: "Capture immutable repricing digest membership and checkpoint-gated daily delivery.",
    statements: [pricingRepricingDigestSchemaSql],
  },
  {
    migrationId: "20261120_pricing_evaluated_decision_policy_origins",
    description: "Locate the complete seller policy origin set for an installed standing capture.",
    statements: [
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS pricing_repricing_policy_origin_account_idx
         ON event_store_events ((payload->>'accountId'), stream_id)
         WHERE event_type = 'pricing.repricing-policy.created'`,
    ],
  },
];
export const pricingEvaluationAuthoritySchemaSql = `
CREATE TABLE IF NOT EXISTS pricing_repricing_standing (
  key text PRIMARY KEY,
  incarnation text NOT NULL,
  epoch integer NOT NULL CHECK (epoch >= 0)
);
CREATE TABLE IF NOT EXISTS pricing_evaluated_decisions (
  request_id text PRIMARY KEY,
  evaluation_id text NOT NULL UNIQUE,
  command_fingerprint text NOT NULL,
  seller_account_id text NOT NULL,
  budget_day date NOT NULL,
  terminal_binding jsonb NOT NULL,
  evidence jsonb NOT NULL,
  evidence_hash text NOT NULL CHECK (length(evidence_hash) = 64),
  status text NOT NULL CHECK (status IN ('PREPARED', 'COMMITTED', 'ABORTED'))
);
CREATE INDEX IF NOT EXISTS pricing_evaluated_decisions_settlement_idx
  ON pricing_evaluated_decisions (seller_account_id, budget_day, request_id) WHERE status = 'PREPARED';
`;
