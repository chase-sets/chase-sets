import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";

export const settlementWalletSchemaSql = `
CREATE TABLE IF NOT EXISTS settlement_wallet_pages (
  account_id text PRIMARY KEY,
  currency_code text NOT NULL,
  pending_balance_amount numeric(12, 2) NOT NULL,
  available_balance_amount numeric(12, 2) NOT NULL,
  total_credited_amount numeric(12, 2) NOT NULL,
  total_debited_amount numeric(12, 2) NOT NULL,
  negative_balance_status text NOT NULL DEFAULT 'in-good-standing'
    CHECK (negative_balance_status IN ('in-good-standing', 'negative', 'collections')),
  negative_balance_started_at timestamptz NULL,
  collections_escalated_at timestamptz NULL,
  opened_at timestamptz NULL,
  updated_at timestamptz NULL,
  prepaid_balance_amount numeric(12, 2) NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS settlement_ledger_entry_pages (
  ledger_entry_id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES settlement_wallet_pages (account_id) ON DELETE CASCADE,
  kind text NOT NULL,
  direction text NOT NULL,
  amount numeric(12, 2) NOT NULL,
  currency_code text NOT NULL,
  funds_status text NOT NULL,
  order_id text NULL,
  payment_id text NULL,
  payout_id text NULL,
  description text NULL,
  posted_at timestamptz NOT NULL,
  available_at timestamptz NULL,
  updated_at timestamptz NOT NULL,
  prepaid_amount numeric(12, 2) NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS settlement_ledger_entry_pages_account_idx
  ON settlement_ledger_entry_pages (account_id, posted_at DESC, ledger_entry_id DESC);

CREATE INDEX IF NOT EXISTS settlement_ledger_entry_pages_payout_idx
  ON settlement_ledger_entry_pages (payout_id)
  WHERE payout_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS settlement_wallet_spend_holds (
  hold_id text PRIMARY KEY,
  account_id text NOT NULL,
  payment_id text NULL,
  amount numeric(12, 2) NOT NULL,
  currency_code text NOT NULL,
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'released')),
  placed_at timestamptz NOT NULL,
  expires_at timestamptz NULL,
  released_at timestamptz NULL,
  release_reason text NULL,
  updated_at timestamptz NOT NULL,
  prepaid_amount numeric(12, 2) NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS settlement_wallet_spend_holds_active_account_idx
  ON settlement_wallet_spend_holds (account_id)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS settlement_wallet_spend_holds_active_expiry_idx
  ON settlement_wallet_spend_holds (expires_at)
  WHERE status = 'active' AND expires_at IS NOT NULL;

-- A retained database gets the Prepaid Balance columns here, before anything reads them. Each is a
-- constant NOT NULL default, so adding it rewrites nothing and repeating it changes nothing.
ALTER TABLE settlement_wallet_pages
  ADD COLUMN IF NOT EXISTS prepaid_balance_amount numeric(12, 2) NOT NULL DEFAULT 0;

ALTER TABLE settlement_ledger_entry_pages
  ADD COLUMN IF NOT EXISTS prepaid_amount numeric(12, 2) NOT NULL DEFAULT 0;

ALTER TABLE settlement_wallet_spend_holds
  ADD COLUMN IF NOT EXISTS prepaid_amount numeric(12, 2) NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS settlement_wallet_prepaid_items (
  account_id text NOT NULL,
  item_kind text NOT NULL
    CHECK (item_kind IN ('refund-reservation', 'refund-exception', 'dispute')),
  item_id text NOT NULL,
  funding_id text NOT NULL,
  refund_id text NULL,
  amount numeric(12, 2) NOT NULL,
  fee_amount numeric(12, 2) NULL,
  status text NOT NULL
    CHECK (status IN ('active', 'committed', 'released', 'open', 'pending', 'applied')),
  reason text NULL,
  opened_at timestamptz NOT NULL,
  closed_at timestamptz NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (account_id, item_kind, item_id)
);

CREATE INDEX IF NOT EXISTS settlement_wallet_prepaid_items_open_idx
  ON settlement_wallet_prepaid_items (opened_at)
  WHERE status IN ('active', 'open', 'pending');

CREATE TABLE IF NOT EXISTS settlement_wallet_funding_kept_facts (
  event_id text PRIMARY KEY,
  kept_sequence bigserial NOT NULL,
  event_type text NOT NULL,
  account_id text NOT NULL,
  funding_id text NOT NULL,
  event_data jsonb NOT NULL,
  event_context jsonb NOT NULL,
  held_reason text NULL,
  attempt_count integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NULL,
  operator_user_id text NULL,
  operator_action_at timestamptz NULL,
  kept_at timestamptz NOT NULL DEFAULT now(),
  applying_until timestamptz NULL,
  last_failure_reason text NULL
);

CREATE INDEX IF NOT EXISTS settlement_wallet_funding_kept_facts_order_idx
  ON settlement_wallet_funding_kept_facts (kept_sequence);

CREATE INDEX IF NOT EXISTS settlement_wallet_funding_kept_facts_account_idx
  ON settlement_wallet_funding_kept_facts (account_id, kept_sequence);

CREATE TABLE IF NOT EXISTS settlement_wallet_funding_kept_fact_actions (
  action_sequence bigserial PRIMARY KEY,
  event_id text NOT NULL,
  event_type text NOT NULL,
  account_id text NOT NULL,
  funding_id text NOT NULL,
  action text NOT NULL
    CHECK (action IN ('set-aside', 'returned', 'applied')),
  fact_count integer NOT NULL,
  operator_user_id text NULL,
  reason text NOT NULL,
  acted_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS settlement_wallet_funding_kept_fact_actions_funding_idx
  ON settlement_wallet_funding_kept_fact_actions (account_id, funding_id, action_sequence);
`;

const settlementWalletSpendHoldsTableSql = `CREATE TABLE IF NOT EXISTS settlement_wallet_spend_holds (
  hold_id text PRIMARY KEY,
  account_id text NOT NULL,
  payment_id text NULL,
  amount numeric(12, 2) NOT NULL,
  currency_code text NOT NULL,
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'released')),
  placed_at timestamptz NOT NULL,
  expires_at timestamptz NULL,
  released_at timestamptz NULL,
  release_reason text NULL,
  updated_at timestamptz NOT NULL
);`;

const settlementWalletSpendHoldsActiveAccountIndexSql = `CREATE INDEX CONCURRENTLY IF NOT EXISTS settlement_wallet_spend_holds_active_account_idx
  ON settlement_wallet_spend_holds (account_id)
  WHERE status = 'active';`;

const settlementWalletSpendHoldsActiveExpiryIndexSql = `CREATE INDEX CONCURRENTLY IF NOT EXISTS settlement_wallet_spend_holds_active_expiry_idx
  ON settlement_wallet_spend_holds (expires_at)
  WHERE status = 'active' AND expires_at IS NOT NULL;`;

// Lock-safe reshape of settlement_wallet_pages (a populated hot table): add the
// column with a constant NOT NULL default (metadata-only fast default on
// PostgreSQL 11+, no rewrite), then add the value-domain CHECK as NOT VALID and
// VALIDATE it under SHARE UPDATE EXCLUSIVE -- never an inline CHECK, which would
// force a validating scan under ACCESS EXCLUSIVE against rolling-deploy reads.
const settlementWalletNegativeBalanceColumnsSql = `ALTER TABLE settlement_wallet_pages
  ADD COLUMN IF NOT EXISTS negative_balance_status text NOT NULL DEFAULT 'in-good-standing',
  ADD COLUMN IF NOT EXISTS negative_balance_started_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS collections_escalated_at timestamptz NULL;`;

const settlementWalletNegativeBalanceStatusConstraintSql = `DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'settlement_wallet_pages_negative_balance_status_check'
  ) THEN
    ALTER TABLE settlement_wallet_pages
      ADD CONSTRAINT settlement_wallet_pages_negative_balance_status_check
      CHECK (negative_balance_status IN ('in-good-standing', 'negative', 'collections')) NOT VALID;
  END IF;
END $$;`;

const settlementWalletNegativeBalanceStatusValidateSql = `ALTER TABLE settlement_wallet_pages
  VALIDATE CONSTRAINT settlement_wallet_pages_negative_balance_status_check;`;

const settlementWalletNegativeBalanceIndexSql = `CREATE INDEX CONCURRENTLY IF NOT EXISTS settlement_wallet_pages_negative_balance_idx
  ON settlement_wallet_pages (negative_balance_status, negative_balance_started_at)
  WHERE negative_balance_status <> 'in-good-standing';`;

// Prepaid Balance in the wallet read model. Each column is added with a constant NOT NULL default,
// which is a metadata-only change on a populated table, so every existing wallet, ledger entry and
// spend hold reads as holding no prepaid money without a rewrite.
//   settlement_wallet_pages.prepaid_balance_amount: money added by card and not yet spent,
//     refunded or clawed back. Never part of available_balance_amount.
//   settlement_ledger_entry_pages.prepaid_amount: the part of an entry's amount that moved Prepaid
//     Balance. An entry that moved nothing else has funds_status 'prepaid'.
//   settlement_wallet_spend_holds.prepaid_amount: the part of a hold reserved from Prepaid Balance;
//     the rest is reserved from available balance.
const settlementWalletPrepaidBalanceColumnSql = `ALTER TABLE settlement_wallet_pages
  ADD COLUMN IF NOT EXISTS prepaid_balance_amount numeric(12, 2) NOT NULL DEFAULT 0;`;

const settlementLedgerEntryPrepaidAmountColumnSql = `ALTER TABLE settlement_ledger_entry_pages
  ADD COLUMN IF NOT EXISTS prepaid_amount numeric(12, 2) NOT NULL DEFAULT 0;`;

const settlementWalletSpendHoldPrepaidAmountColumnSql = `ALTER TABLE settlement_wallet_spend_holds
  ADD COLUMN IF NOT EXISTS prepaid_amount numeric(12, 2) NOT NULL DEFAULT 0;`;

// Refund reservations, paid refunds that matched no reservation, and lost card disputes, one row per
// item, so an operator can see what is still open without reading wallet streams. The wallet stream
// stays the authority; this table is rebuilt from it.
//   item_kind 'refund-reservation': status active, committed or released.
//   item_kind 'refund-exception': status open. The card processor paid a refund the wallet did not
//     debit; reason says why.
//   item_kind 'dispute': status pending (waiting to be taken back) or applied.
const settlementWalletPrepaidItemsTableSql = `CREATE TABLE IF NOT EXISTS settlement_wallet_prepaid_items (
  account_id text NOT NULL,
  item_kind text NOT NULL
    CHECK (item_kind IN ('refund-reservation', 'refund-exception', 'dispute')),
  item_id text NOT NULL,
  funding_id text NOT NULL,
  refund_id text NULL,
  amount numeric(12, 2) NOT NULL,
  fee_amount numeric(12, 2) NULL,
  status text NOT NULL
    CHECK (status IN ('active', 'committed', 'released', 'open', 'pending', 'applied')),
  reason text NULL,
  opened_at timestamptz NOT NULL,
  closed_at timestamptz NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (account_id, item_kind, item_id)
);`;

const settlementWalletPrepaidItemsOpenIndexSql = `CREATE INDEX CONCURRENTLY IF NOT EXISTS settlement_wallet_prepaid_items_open_idx
  ON settlement_wallet_prepaid_items (opened_at)
  WHERE status IN ('active', 'open', 'pending');`;

// Wallet Funding facts from Payments that arrived while Prepaid Balance was turned off, in arrival
// order. Normally empty: a row is deleted once its fact has been applied to the wallet. A row with a
// A row with held_reason is never applied automatically: it is set aside for an operator (see the
// wallet funding source reaction). attempt_count and next_attempt_at are set on an account's oldest
// waiting row each time it could not be applied, and say when that account is tried again.
// operator_user_id and operator_action_at name the operator who last set the row aside or returned
// it. applying_until is set when a pass begins applying the row: until then the row cannot be set
// aside, so a fact is never answered as set aside while it is being applied. last_failure_reason
// says why the row could not be applied when it was last tried. It is an ordinary logged table and
// no projection group owns it, so neither a crash nor a rebuild empties it.
const settlementWalletFundingKeptFactsTableSql = `CREATE TABLE IF NOT EXISTS settlement_wallet_funding_kept_facts (
  event_id text PRIMARY KEY,
  kept_sequence bigserial NOT NULL,
  event_type text NOT NULL,
  account_id text NOT NULL,
  funding_id text NOT NULL,
  event_data jsonb NOT NULL,
  event_context jsonb NOT NULL,
  held_reason text NULL,
  attempt_count integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NULL,
  operator_user_id text NULL,
  operator_action_at timestamptz NULL,
  kept_at timestamptz NOT NULL DEFAULT now(),
  applying_until timestamptz NULL,
  last_failure_reason text NULL
);`;

const settlementWalletFundingKeptFactsOrderIndexSql = `CREATE INDEX CONCURRENTLY IF NOT EXISTS settlement_wallet_funding_kept_facts_order_idx
  ON settlement_wallet_funding_kept_facts (kept_sequence);`;

const settlementWalletFundingKeptFactsAccountIndexSql = `CREATE INDEX CONCURRENTLY IF NOT EXISTS settlement_wallet_funding_kept_facts_account_idx
  ON settlement_wallet_funding_kept_facts (account_id, kept_sequence);`;

// A database that ran the migration above before these two columns existed gets them here. Both
// are nullable with no default, so adding them rewrites nothing and repeating it changes nothing.
const settlementWalletFundingKeptFactsApplyingColumnsSql = `ALTER TABLE settlement_wallet_funding_kept_facts
  ADD COLUMN IF NOT EXISTS applying_until timestamptz NULL,
  ADD COLUMN IF NOT EXISTS last_failure_reason text NULL;`;

// Every operator action on a kept Wallet Funding fact: who set it aside or returned it, why and
// when. A row is written in the statement that changes the kept fact and is never changed or
// deleted, so it outlives the kept row, which is deleted once its fact has been applied.
//   action 'set-aside' and 'returned': an operator's action; operator_user_id names the operator.
//   action 'applied': a pass removed a fact that was set aside while that pass was already applying
//     it; operator_user_id is null.
// event_id is the fact the action named, and fact_count how many kept facts it changed. It is an
// ordinary logged table and no projection group owns it.
const settlementWalletFundingKeptFactActionsTableSql = `CREATE TABLE IF NOT EXISTS settlement_wallet_funding_kept_fact_actions (
  action_sequence bigserial PRIMARY KEY,
  event_id text NOT NULL,
  event_type text NOT NULL,
  account_id text NOT NULL,
  funding_id text NOT NULL,
  action text NOT NULL
    CHECK (action IN ('set-aside', 'returned', 'applied')),
  fact_count integer NOT NULL,
  operator_user_id text NULL,
  reason text NOT NULL,
  acted_at timestamptz NOT NULL
);`;

const settlementWalletFundingKeptFactActionsFundingIndexSql = `CREATE INDEX CONCURRENTLY IF NOT EXISTS settlement_wallet_funding_kept_fact_actions_funding_idx
  ON settlement_wallet_funding_kept_fact_actions (account_id, funding_id, action_sequence);`;

export const settlementWalletSchemaMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20260707_settlement_wallet_negative_balance_columns",
    description: "Backfill settlement wallet negative-balance columns and create the lookup index.",
    statements: [
      "SET lock_timeout = '5s';",
      settlementWalletNegativeBalanceColumnsSql,
      settlementWalletNegativeBalanceStatusConstraintSql,
      settlementWalletNegativeBalanceStatusValidateSql,
      settlementWalletNegativeBalanceIndexSql,
    ],
  },
  {
    migrationId: "20260715_settlement_wallet_spend_holds",
    description: "Create the buyer-spend hold read model backing the balance-credit reservation.",
    statements: [
      "SET lock_timeout = '5s';",
      settlementWalletSpendHoldsTableSql,
      settlementWalletSpendHoldsActiveAccountIndexSql,
      settlementWalletSpendHoldsActiveExpiryIndexSql,
    ],
  },
  {
    migrationId: "20261224_settlement_wallet_prepaid_balance",
    description: "Add Prepaid Balance to the wallet, ledger entry and spend hold read models.",
    statements: [
      "SET lock_timeout = '5s';",
      settlementWalletPrepaidBalanceColumnSql,
      settlementLedgerEntryPrepaidAmountColumnSql,
      settlementWalletSpendHoldPrepaidAmountColumnSql,
    ],
  },
  {
    migrationId: "20261225_settlement_wallet_prepaid_items_and_kept_facts",
    description:
      "Create the prepaid refund and dispute read model, and the table that keeps Wallet Funding facts while Prepaid Balance is off.",
    statements: [
      "SET lock_timeout = '5s';",
      settlementWalletPrepaidItemsTableSql,
      settlementWalletPrepaidItemsOpenIndexSql,
      settlementWalletFundingKeptFactsTableSql,
      settlementWalletFundingKeptFactsOrderIndexSql,
      settlementWalletFundingKeptFactsAccountIndexSql,
    ],
  },
  {
    migrationId: "20261226_settlement_wallet_funding_kept_fact_actions",
    description:
      "Record operator actions on kept Wallet Funding facts, and when a kept fact is being applied and why it last failed.",
    statements: [
      "SET lock_timeout = '5s';",
      settlementWalletFundingKeptFactsApplyingColumnsSql,
      settlementWalletFundingKeptFactActionsTableSql,
      settlementWalletFundingKeptFactActionsFundingIndexSql,
    ],
  },
];
