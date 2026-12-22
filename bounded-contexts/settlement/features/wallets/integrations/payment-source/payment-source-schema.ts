import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";

export const settlementPaymentSourceSchemaSql = `
CREATE TABLE IF NOT EXISTS settlement_payment_sources (
  payment_id text PRIMARY KEY,
  buyer_account_id text NOT NULL,
  order_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  seller_payouts jsonb NOT NULL DEFAULT '[]'::jsonb,
  amount numeric(12,2) NOT NULL,
  balance_credit_amount numeric(12,2) NOT NULL DEFAULT 0,
  processor_amount numeric(12,2) NOT NULL DEFAULT 0,
  currency_code text NOT NULL,
  processor_name text NOT NULL,
  processor_payment_reference text NOT NULL,
  processor_status text NOT NULL,
  status text NOT NULL,
  failure_code text NULL,
  failure_message text NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  captured_at timestamptz NULL,
  failed_at timestamptz NULL,
  cancelled_at timestamptz NULL,
  refunded_at timestamptz NULL,
  disputed_at timestamptz NULL,
  last_stream_version integer NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS settlement_payment_sources_status_idx
  ON settlement_payment_sources (status, updated_at DESC, payment_id DESC);

ALTER TABLE settlement_payment_sources
  ADD COLUMN IF NOT EXISTS balance_credit_amount numeric(12,2) NOT NULL DEFAULT 0;

ALTER TABLE settlement_payment_sources
  ADD COLUMN IF NOT EXISTS processor_amount numeric(12,2) NOT NULL DEFAULT 0;

ALTER TABLE settlement_payment_sources
  ADD COLUMN IF NOT EXISTS seller_payouts jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE settlement_payment_sources
  ADD COLUMN IF NOT EXISTS refunded_at timestamptz NULL;

ALTER TABLE settlement_payment_sources
  ADD COLUMN IF NOT EXISTS disputed_at timestamptz NULL;

CREATE TABLE IF NOT EXISTS settlement_refund_sources (
  refund_id text PRIMARY KEY,
  payment_id text NOT NULL,
  order_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  amount numeric(12,2) NOT NULL,
  currency_code text NOT NULL,
  reason text NOT NULL,
  processor_name text NOT NULL,
  processor_status text NOT NULL,
  processor_refund_reference text NULL,
  status text NOT NULL,
  failure_code text NULL,
  failure_message text NULL,
  requested_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  issued_at timestamptz NULL,
  failed_at timestamptz NULL,
  last_stream_version integer NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS settlement_refund_sources_payment_idx
  ON settlement_refund_sources (payment_id, updated_at DESC, refund_id DESC);

CREATE INDEX IF NOT EXISTS settlement_refund_sources_status_idx
  ON settlement_refund_sources (status, updated_at DESC, refund_id DESC);

CREATE TABLE IF NOT EXISTS settlement_protection_reserve_facts (
  fact_id text PRIMARY KEY,
  fact_kind text NOT NULL CHECK (fact_kind IN ('contribution', 'reversal')),
  order_id text NOT NULL,
  payment_id text NOT NULL,
  payment_stream_version integer NOT NULL,
  protection_amount numeric(12,2) NOT NULL,
  allowance_amount numeric(12,2) NOT NULL,
  overage_amount numeric(12,2) NOT NULL,
  recorded_at timestamptz NOT NULL,
  CHECK (protection_amount >= 0 AND allowance_amount >= 0 AND overage_amount >= 0),
  CHECK (protection_amount = allowance_amount + overage_amount)
);

CREATE UNIQUE INDEX IF NOT EXISTS settlement_protection_reserve_contribution_order_key
  ON settlement_protection_reserve_facts (order_id)
  WHERE fact_kind = 'contribution';

CREATE INDEX IF NOT EXISTS settlement_protection_reserve_facts_recorded_idx
  ON settlement_protection_reserve_facts (recorded_at, order_id);
`;

export const settlementPaymentSourceSchemaMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20261222_settlement_account_review_counts",
    description:
      "Recount seller reviews that a new payment had counted while hidden, held, excluded or written about a buyer.",
    statements: [
      `SET lock_timeout = '5s'`,
      `UPDATE settlement_account_risk_sources risk
   SET review_count = counted.review_count,
       average_rating = counted.average_rating,
       revision = risk.revision + 1
  FROM (
    SELECT account.account_id,
           COUNT(review.review_id)::integer AS review_count,
           ROUND(AVG(review.rating)::numeric, 2) AS average_rating
      FROM settlement_account_risk_sources account
      LEFT JOIN (
        settlement_account_review_sources review
        INNER JOIN settlement_order_trust_signal_sources trust_source
           ON trust_source.order_id = review.order_id
          AND trust_source.seller_account_id = review.subject_account_id
          AND trust_source.trust_signal_eligible = TRUE
      ) ON review.subject_account_id = account.account_id
       AND review.status = 'active'
       AND review.author_role = 'buyer'
       AND review.revealed_at IS NOT NULL
       AND review.held = false
       AND review.scoring_disposition = 'included'
     GROUP BY account.account_id
  ) counted
 WHERE risk.account_id = counted.account_id
   AND (risk.review_count, risk.average_rating)
       IS DISTINCT FROM (counted.review_count, counted.average_rating)`,
    ],
  },
] as const;
