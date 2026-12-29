import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";

/**
 * How many units each Listing offers, and the units its Orders took that Marketplace has not counted yet. A Listing's
 * row is the lock every claim on it takes. None of these is a page: a rebuild keeps all three, so an old quantity is
 * never compared with a new sale. Nothing is refused before `ready_at`, while old Listings are still being read in.
 *
 * A claim counts once per `claim_id` (an Order, or an Offer being accepted), whatever number of attempts made one.
 */
export const orderingListingQuantitySchemaSql = `
CREATE TABLE IF NOT EXISTS ordering_listing_quantities (
  listing_id text PRIMARY KEY,
  quantity integer NOT NULL CHECK (quantity >= 0),
  follows_stock boolean NOT NULL DEFAULT false,
  stream_version bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS ordering_listing_quantity_claims (
  attempt_id text NOT NULL,
  claim_id text NOT NULL,
  listing_id text NOT NULL,
  source_id text NOT NULL,
  seller_account_id text NOT NULL,
  units integer NOT NULL CHECK (units > 0),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (attempt_id, claim_id, listing_id)
);

CREATE INDEX IF NOT EXISTS ordering_listing_quantity_claims_listing_idx
  ON ordering_listing_quantity_claims (listing_id, expires_at);

CREATE INDEX IF NOT EXISTS ordering_listing_quantity_claims_claim_idx
  ON ordering_listing_quantity_claims (claim_id);

CREATE INDEX IF NOT EXISTS ordering_listing_quantity_claims_source_idx
  ON ordering_listing_quantity_claims (source_id);

CREATE INDEX IF NOT EXISTS ordering_listing_quantity_claims_expiry_idx
  ON ordering_listing_quantity_claims (expires_at);

CREATE TABLE IF NOT EXISTS ordering_listing_quantity_start (
  only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  started_at timestamptz NOT NULL DEFAULT now(),
  ready_at timestamptz NULL
);

INSERT INTO ordering_listing_quantity_start DEFAULT VALUES ON CONFLICT DO NOTHING;
`;

export const orderingListingQuantitySchemaMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20261229_ordering_listing_quantity_claims",
    description: "Claim a Listing's units before an Order is created, so two buyers cannot pass its typed quantity.",
    statements: ["SET LOCAL lock_timeout = '5s';", orderingListingQuantitySchemaSql],
  },
];
