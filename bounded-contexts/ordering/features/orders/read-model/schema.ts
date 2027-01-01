import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";

export const orderingOrderSchemaSql = `
CREATE TABLE IF NOT EXISTS ordering_order_pages (
  order_id text PRIMARY KEY,
  source_type text NOT NULL,
  source_reference_id text NULL,
  buyer_account_id text NOT NULL,
  seller_account_id text NOT NULL,
  shipping_option text NOT NULL,
  item_subtotal_amount numeric(12,2) NOT NULL,
  shipping_base_amount numeric(12,2) NOT NULL,
  shipping_discount_amount numeric(12,2) NOT NULL,
  shipping_allowance_amount numeric(12,2) NOT NULL DEFAULT 0,
  shipping_overage_amount numeric(12,2) NOT NULL DEFAULT 0,
  protection_amount numeric(12,2) NOT NULL DEFAULT 0,
  protection_allowance_amount numeric(12,2) NOT NULL DEFAULT 0,
  protection_overage_amount numeric(12,2) NOT NULL DEFAULT 0,
  shipping_charge_amount numeric(12,2) NOT NULL,
  sales_tax_amount numeric(12,2) NOT NULL DEFAULT 0,
  taxable_amount numeric(12,2) NOT NULL DEFAULT 0,
  tax_jurisdiction_country text NOT NULL DEFAULT 'US',
  tax_jurisdiction_state text NULL,
  tax_rate_bps integer NOT NULL DEFAULT 0,
  tax_provider_name text NOT NULL DEFAULT 'local-stub',
  tax_provider_quote_reference text NULL,
  tax_quoted_at timestamptz NOT NULL DEFAULT now(),
  total_amount numeric(12,2) NOT NULL,
  marketplace_sales_fee_amount numeric(12,2) NOT NULL,
  seller_net_amount numeric(12,2) NOT NULL,
  seller_item_net_amount numeric(12,2) NOT NULL DEFAULT 0,
  seller_payout_amount numeric(12,2) NOT NULL DEFAULT 0,
  shipping_allowance_percentage_bps integer NOT NULL DEFAULT 500,
  terms_schedule_id text NULL,
  terms_agreement_id text NULL,
  terms_resolved_at timestamptz NOT NULL,
  shipping_destination_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  shipping_origin_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  shipping_plan_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL,
  pending_payment_at timestamptz NULL,
  payment_deadline_at timestamptz NULL,
  payment_deadline_policy text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  cancelled_at timestamptz NULL,
  cancellation_reason text NULL,
  ready_for_fulfillment_at timestamptz NULL
);

CREATE INDEX IF NOT EXISTS ordering_order_pages_buyer_idx
  ON ordering_order_pages (buyer_account_id, updated_at DESC, order_id DESC);

CREATE INDEX IF NOT EXISTS ordering_order_pages_seller_idx
  ON ordering_order_pages (seller_account_id, updated_at DESC, order_id DESC);

ALTER TABLE ordering_order_pages
  ADD COLUMN IF NOT EXISTS sales_tax_amount numeric(12,2) NOT NULL DEFAULT 0;
ALTER TABLE ordering_order_pages
  ADD COLUMN IF NOT EXISTS taxable_amount numeric(12,2) NOT NULL DEFAULT 0;
ALTER TABLE ordering_order_pages
  ADD COLUMN IF NOT EXISTS tax_jurisdiction_country text NOT NULL DEFAULT 'US';
ALTER TABLE ordering_order_pages
  ADD COLUMN IF NOT EXISTS tax_jurisdiction_state text NULL;
ALTER TABLE ordering_order_pages
  ADD COLUMN IF NOT EXISTS tax_rate_bps integer NOT NULL DEFAULT 0;
ALTER TABLE ordering_order_pages
  ADD COLUMN IF NOT EXISTS tax_provider_name text NOT NULL DEFAULT 'local-stub';
ALTER TABLE ordering_order_pages
  ADD COLUMN IF NOT EXISTS tax_provider_quote_reference text NULL;
ALTER TABLE ordering_order_pages
  ADD COLUMN IF NOT EXISTS tax_quoted_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE ordering_order_pages
  ADD COLUMN IF NOT EXISTS shipping_allowance_amount numeric(12,2) NOT NULL DEFAULT 0;
ALTER TABLE ordering_order_pages
  ADD COLUMN IF NOT EXISTS shipping_overage_amount numeric(12,2) NOT NULL DEFAULT 0;
ALTER TABLE ordering_order_pages
  ADD COLUMN IF NOT EXISTS protection_amount numeric(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS protection_allowance_amount numeric(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS protection_overage_amount numeric(12,2) NOT NULL DEFAULT 0;
ALTER TABLE ordering_order_pages
  ADD COLUMN IF NOT EXISTS seller_item_net_amount numeric(12,2) NOT NULL DEFAULT 0;
ALTER TABLE ordering_order_pages
  ADD COLUMN IF NOT EXISTS seller_payout_amount numeric(12,2) NOT NULL DEFAULT 0;
ALTER TABLE ordering_order_pages
  ADD COLUMN IF NOT EXISTS shipping_allowance_percentage_bps integer NOT NULL DEFAULT 500;
ALTER TABLE ordering_order_pages
  ADD COLUMN IF NOT EXISTS shipping_destination_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE ordering_order_pages
  ADD COLUMN IF NOT EXISTS shipping_origin_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE ordering_order_pages
  ADD COLUMN IF NOT EXISTS shipping_plan_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE ordering_order_pages
  ADD COLUMN IF NOT EXISTS display_reference text NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS ordering_order_line_pages (
  order_id text NOT NULL,
  line_id text NOT NULL,
  line_index integer NOT NULL,
  listing_id text NOT NULL,
  inventory_item_id text NOT NULL,
  catalog_catalog_item_id text NOT NULL,
  product_id text NOT NULL,
  item_title text NOT NULL,
  item_subtitle text NULL,
  selected_options jsonb NOT NULL DEFAULT '[]'::jsonb,
  product_summary text NULL,
  unit_price_amount numeric(12,2) NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  line_total_amount numeric(12,2) NOT NULL,
  marketplace_sales_fee_percentage_bps integer NOT NULL DEFAULT 0,
  marketplace_sales_fee_fixed_amount numeric(12,2) NOT NULL DEFAULT 0,
  marketplace_sales_fee_cap_amount numeric(12,2) NULL,
  marketplace_sales_fee_unit_amount numeric(12,2) NOT NULL,
  marketplace_sales_fee_total_amount numeric(12,2) NOT NULL,
  seller_net_unit_amount numeric(12,2) NOT NULL,
  seller_net_total_amount numeric(12,2) NOT NULL,
  listing_evidence_snapshot jsonb NULL,
  card_variant text NULL,
  PRIMARY KEY (order_id, line_id)
);

CREATE INDEX IF NOT EXISTS ordering_order_line_pages_order_idx
  ON ordering_order_line_pages (order_id, line_index ASC);

CREATE INDEX IF NOT EXISTS ordering_order_line_pages_catalog_version_idx
  ON ordering_order_line_pages (product_id);

ALTER TABLE ordering_order_line_pages
  ADD COLUMN IF NOT EXISTS marketplace_sales_fee_percentage_bps integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS marketplace_sales_fee_fixed_amount numeric(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS marketplace_sales_fee_cap_amount numeric(12,2) NULL,
  ADD COLUMN IF NOT EXISTS listing_evidence_snapshot jsonb NULL,
  ADD COLUMN IF NOT EXISTS card_variant text NULL;

CREATE TABLE IF NOT EXISTS ordering_order_hold_pages (
  hold_id text PRIMARY KEY,
  order_id text NOT NULL,
  seller_account_id text NOT NULL,
  inventory_item_id text NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  status text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  released_at timestamptz NULL
);

CREATE INDEX IF NOT EXISTS ordering_order_hold_pages_order_idx
  ON ordering_order_hold_pages (order_id, created_at ASC);

-- Command-side identity ledger: checkout retries consult this authoritative
-- claim instead of waiting for ordering_order_pages projection catch-up.
CREATE TABLE IF NOT EXISTS ordering_order_source_claims (
  source_type text NOT NULL,
  source_reference_id text NOT NULL,
  buyer_account_id text NOT NULL,
  order_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL CHECK (status IN ('pending', 'created', 'compensating')),
  ordered_lines jsonb NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source_type, source_reference_id)
);
ALTER TABLE ordering_order_source_claims
  ADD COLUMN IF NOT EXISTS ordered_lines jsonb NULL;

CREATE TABLE IF NOT EXISTS ordering_evidence_window_sources (
  window_id text NOT NULL CHECK (window_id ~ '^[0-9a-f]{32}$'),
  sub_invocation text NOT NULL CHECK (sub_invocation IN ('2a', '2b')),
  source_type text NOT NULL CHECK (source_type IN ('cart-checkout', 'buy-now', 'offer-acceptance')),
  source_reference_id text NOT NULL CHECK (octet_length(source_reference_id) BETWEEN 1 AND 256),
  buyer_account_id text NOT NULL CHECK (octet_length(buyer_account_id) BETWEEN 1 AND 256),
  window_opened_at timestamptz NOT NULL,
  creator_state text NOT NULL DEFAULT 'open' CHECK (creator_state IN ('open', 'closed')),
  discharged_at timestamptz NULL,
  terminal_report jsonb NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version BETWEEN 1 AND 2147483647),
  PRIMARY KEY (window_id, sub_invocation),
  UNIQUE (source_type, source_reference_id, buyer_account_id),
  CHECK (octet_length(source_type) BETWEEN 1 AND 256),
  CHECK ((discharged_at IS NULL) = (terminal_report IS NULL)),
  CHECK (discharged_at IS NULL OR creator_state = 'closed')
);

CREATE TABLE IF NOT EXISTS ordering_order_refund_timeline_pages (
  refund_id text NOT NULL,
  order_id text NOT NULL,
  payment_id text NOT NULL,
  amount numeric(12,2) NULL,
  currency_code text NOT NULL,
  status text NOT NULL,
  requested_at timestamptz NOT NULL,
  issued_at timestamptz NULL,
  failed_at timestamptz NULL,
  last_stream_version bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (refund_id, order_id)
);

CREATE INDEX IF NOT EXISTS ordering_order_refund_timeline_order_idx
  ON ordering_order_refund_timeline_pages (order_id, requested_at ASC, refund_id ASC);

CREATE TABLE IF NOT EXISTS ordering_order_refund_totals (
  order_id text PRIMARY KEY,
  refunded_amount numeric(12,2) NOT NULL,
  currency_code text NOT NULL,
  refunded_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS ordering_order_support_money_pages (
  support_request_id text PRIMARY KEY,
  order_id text NOT NULL,
  buyer_account_id text NOT NULL,
  seller_account_id text NOT NULL,
  flow_type text NOT NULL,
  status text NOT NULL,
  resolution_type text NULL,
  refund_amount numeric(12,2) NULL,
  active_hold boolean NOT NULL,
  opened_at timestamptz NOT NULL,
  resolved_at timestamptz NULL,
  released_at timestamptz NULL,
  last_stream_version bigint NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS ordering_order_support_money_order_idx
  ON ordering_order_support_money_pages (order_id, opened_at ASC, support_request_id ASC);

CREATE TABLE IF NOT EXISTS ordering_order_hold_reconciliations (
  support_request_id text PRIMARY KEY,
  reconciled_at timestamptz NOT NULL,
  last_stream_version bigint NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS ordering_listing_purchase_limit_claims (
  claim_id text PRIMARY KEY,
  source_type text NOT NULL,
  source_reference_id text NOT NULL,
  buyer_account_id text NOT NULL,
  listing_id text NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  status text NOT NULL DEFAULT 'claimed',
  usage_residue_upper_bound_units integer NULL,
  claimed_at timestamptz NOT NULL DEFAULT now(),
  released_at timestamptz NULL,
  UNIQUE (source_type, source_reference_id, buyer_account_id, listing_id)
);

ALTER TABLE ordering_listing_purchase_limit_claims
  ADD COLUMN IF NOT EXISTS usage_residue_upper_bound_units integer NULL;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ordering_purchase_limit_usage_residue_bound_check') THEN
    ALTER TABLE ordering_listing_purchase_limit_claims
      ADD CONSTRAINT ordering_purchase_limit_usage_residue_bound_check
      CHECK (usage_residue_upper_bound_units IS NULL OR
        (usage_residue_upper_bound_units > 0 AND usage_residue_upper_bound_units <= quantity));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS ordering_listing_purchase_limit_claims_usage_idx
  ON ordering_listing_purchase_limit_claims (buyer_account_id, listing_id, status);

CREATE TABLE IF NOT EXISTS ordering_listing_purchase_limit_usage (
  buyer_account_id text NOT NULL,
  listing_id text NOT NULL,
  marketplace_day date NOT NULL,
  day_quantity integer NOT NULL DEFAULT 0 CHECK (day_quantity >= 0),
  customer_account_quantity integer NOT NULL DEFAULT 0 CHECK (customer_account_quantity >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (buyer_account_id, listing_id)
);

-- Seller Order Capacity enforcement (m127). Mirrors the
-- availability-inputs pattern: a projected fact table fed by marketplace's
-- setting events, and a truthful command-side claims ledger (like
-- ordering_listing_purchase_limit_claims above) that is the single row lock
-- target serializing concurrent plan-stage claims/releases for a seller.
-- max_open_orders NULL means unlimited (no row, or a cleared row) -- the
-- claim path takes zero locks in that case.
CREATE TABLE IF NOT EXISTS ordering_seller_order_capacity_inputs (
  seller_account_id text PRIMARY KEY,
  max_open_orders integer NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- One row per Open Order (the Open Order glossary term, m127):
-- inserted transactionally at plan-claim time before CreateOrder, released
-- on ordering.order.cancelled (every reason) and on
-- fulfillment.shipment.dispatched. Never sourced from event replay -- like
-- the purchase-limit claims table, this is command-side derived state, not
-- a projection-owned read model, so it is intentionally absent from any
-- projectionGroup's ownedTables.
CREATE TABLE IF NOT EXISTS ordering_seller_open_order_claims (
  order_id text PRIMARY KEY,
  seller_account_id text NOT NULL,
  status text NOT NULL DEFAULT 'claimed',
  claimed_at timestamptz NOT NULL DEFAULT now(),
  released_at timestamptz NULL
);

CREATE INDEX IF NOT EXISTS ordering_seller_open_order_claims_open_idx
  ON ordering_seller_open_order_claims (seller_account_id)
  WHERE status = 'claimed';

-- Places held for the Orders of Offers that are being accepted, taken under
-- the seller's capacity row lock before Marketplace commits the acceptance.
-- One row per attempt, source and future Order; order_key hashes the buyer,
-- destination and ship-from address. Command-side state like the claims above.
CREATE TABLE IF NOT EXISTS ordering_offer_order_admissions (
  attempt_id text NOT NULL,
  source_id text NOT NULL,
  order_key text NOT NULL,
  seller_account_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('reserved', 'used')),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (attempt_id, source_id, order_key)
);

CREATE INDEX IF NOT EXISTS ordering_offer_order_admissions_seller_idx
  ON ordering_offer_order_admissions (seller_account_id, source_id);

CREATE INDEX IF NOT EXISTS ordering_offer_order_admissions_expiry_idx
  ON ordering_offer_order_admissions (expires_at);
`;

export const orderingOrderSchemaMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20260927_ordering_order_source_compensation",
    description: "Retain failed checkout source identity until capacity signals are reconciled.",
    statements: [
      `BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE ordering_order_source_claims
  DROP CONSTRAINT IF EXISTS ordering_order_source_claims_status_check;
ALTER TABLE ordering_order_source_claims
  ADD CONSTRAINT ordering_order_source_claims_status_check
  CHECK (status IN ('pending', 'created', 'compensating'));
COMMIT;`,
    ],
  },
  {
    migrationId: "20260926_ordering_evidence_window_sources",
    description: "Fence Ordering source creation and retain bounded purchase-limit residue provenance.",
    statements: [
      `BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE TABLE IF NOT EXISTS ordering_evidence_window_sources (
  window_id text NOT NULL CHECK (window_id ~ '^[0-9a-f]{32}$'),
  sub_invocation text NOT NULL CHECK (sub_invocation IN ('2a', '2b')),
  source_type text NOT NULL CHECK (source_type IN ('cart-checkout', 'buy-now', 'offer-acceptance')),
  source_reference_id text NOT NULL CHECK (octet_length(source_reference_id) BETWEEN 1 AND 256),
  buyer_account_id text NOT NULL CHECK (octet_length(buyer_account_id) BETWEEN 1 AND 256),
  window_opened_at timestamptz NOT NULL,
  creator_state text NOT NULL DEFAULT 'open' CHECK (creator_state IN ('open', 'closed')),
  discharged_at timestamptz NULL,
  terminal_report jsonb NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version BETWEEN 1 AND 2147483647),
  PRIMARY KEY (window_id, sub_invocation),
  UNIQUE (source_type, source_reference_id, buyer_account_id),
  CHECK (octet_length(source_type) BETWEEN 1 AND 256),
  CHECK ((discharged_at IS NULL) = (terminal_report IS NULL)),
  CHECK (discharged_at IS NULL OR creator_state = 'closed')
);
ALTER TABLE ordering_listing_purchase_limit_claims
  ADD COLUMN IF NOT EXISTS usage_residue_upper_bound_units integer NULL;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ordering_purchase_limit_usage_residue_bound_check') THEN
    ALTER TABLE ordering_listing_purchase_limit_claims
      ADD CONSTRAINT ordering_purchase_limit_usage_residue_bound_check
      CHECK (usage_residue_upper_bound_units IS NULL OR
        (usage_residue_upper_bound_units > 0 AND usage_residue_upper_bound_units <= quantity));
  END IF;
END $$;
COMMIT;`,
    ],
  },
  {
    migrationId: "20260715_ordering_order_source_claims",
    description: "Claim each checkout order source once before creating its durable order set.",
    statements: [
      `CREATE TABLE IF NOT EXISTS ordering_order_source_claims (
  source_type text NOT NULL,
  source_reference_id text NOT NULL,
  buyer_account_id text NOT NULL,
  order_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL CHECK (status IN ('pending', 'created')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source_type, source_reference_id)
)`,
      `INSERT INTO ordering_order_source_claims (
  source_type,
  source_reference_id,
  buyer_account_id,
  order_ids,
  status,
  created_at,
  updated_at
)
SELECT
  source_type,
  source_reference_id,
  buyer_account_id,
  jsonb_agg(order_id ORDER BY order_id),
  'created',
  MIN(created_at),
  MAX(updated_at)
FROM ordering_order_pages
WHERE source_reference_id IS NOT NULL
GROUP BY source_type, source_reference_id, buyer_account_id
ON CONFLICT (source_type, source_reference_id) DO NOTHING`,
    ],
  },
  {
    migrationId: "20260713_ordering_order_line_listing_evidence_snapshot",
    description: "Persist immutable accepted-offer Listing Evidence snapshots on order lines.",
    statements: [
      `ALTER TABLE ordering_order_line_pages
  ADD COLUMN IF NOT EXISTS listing_evidence_snapshot jsonb NULL`,
    ],
  },
  {
    migrationId: "20260707_ordering_order_payment_deadline_columns",
    description: "Add payment-deadline read-model columns and due-order index outside boot-time schema SQL.",
    statements: [
      `ALTER TABLE ordering_order_pages ADD COLUMN IF NOT EXISTS pending_payment_at timestamptz NULL`,
      `ALTER TABLE ordering_order_pages ADD COLUMN IF NOT EXISTS payment_deadline_at timestamptz NULL`,
      `ALTER TABLE ordering_order_pages ADD COLUMN IF NOT EXISTS payment_deadline_policy text NULL`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS ordering_order_pages_payment_deadline_idx
  ON ordering_order_pages (payment_deadline_at, order_id)
  WHERE status = 'pending-payment' AND payment_deadline_at IS NOT NULL`,
    ],
  },
  {
    migrationId: "20260711_ordering_order_display_reference_unique_idx",
    description:
      "Add the support-safe order display reference unique index outside boot-time schema SQL. Rows written " +
      "before this migration ran keep the empty-string default and are excluded from the uniqueness check; the " +
      "projector always populates a real reference for every order it creates.",
    statements: [
      `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ordering_order_pages_display_reference_key
  ON ordering_order_pages (display_reference)
  WHERE display_reference <> ''`,
    ],
  },
  {
    migrationId: "20260712_ordering_order_protection_economics",
    description: "Persist Order Protection amount and immutable allowance/overage funding split.",
    statements: [
      `ALTER TABLE ordering_order_pages
  ADD COLUMN IF NOT EXISTS protection_amount numeric(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS protection_allowance_amount numeric(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS protection_overage_amount numeric(12,2) NOT NULL DEFAULT 0`,
    ],
  },
  {
    migrationId: "20260712_ordering_order_line_fee_formula",
    description: "Persist each order line's locked marketplace sales fee formula for audit and replay.",
    statements: [
      `ALTER TABLE ordering_order_line_pages
  ADD COLUMN IF NOT EXISTS marketplace_sales_fee_percentage_bps integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS marketplace_sales_fee_fixed_amount numeric(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS marketplace_sales_fee_cap_amount numeric(12,2) NULL`,
    ],
  },
  {
    migrationId: "20261228_ordering_order_line_card_variant",
    description: "Keep which printing of a card was sold on each order line.",
    statements: [
      `ALTER TABLE ordering_order_line_pages
  ADD COLUMN IF NOT EXISTS card_variant text NULL`,
    ],
  },
  {
    migrationId: "20261231_ordering_order_source_claims_unfinished_idx",
    description: "Find the few unfinished order creations without reading every finished one.",
    statements: [
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS ordering_order_source_claims_unfinished_idx
  ON ordering_order_source_claims (source_type, source_reference_id)
  WHERE status IN ('pending', 'compensating')`,
    ],
  },
  {
    migrationId: "20261231_ordering_order_source_lines",
    description: "Keep which of a checkout's lines its orders hold, and how many copies.",
    statements: [
      `ALTER TABLE ordering_order_source_claims
  ADD COLUMN IF NOT EXISTS ordered_lines jsonb NULL`,
    ],
  },
];
